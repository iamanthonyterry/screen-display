use std::sync::{Arc, Mutex, MutexGuard};

use sd_core::pens::PENS;
use sd_core::protocol::{self, EventState};
use sd_core::{Applied, Command, CommandError, Ink, Show};
use serde_json::Value;
use tokio::sync::{broadcast, watch};

/// What the hub tells everyone listening after a change.
#[derive(Clone, Debug)]
pub enum Push {
    /// The show changed; read it again for the new status.
    Changed,
    /// A protocol 1 event, with its detail.
    Event(&'static str, Value),
}

/// The show every input shares.
#[derive(Clone)]
pub struct Hub {
    show: Arc<Mutex<Show>>,
    tx: broadcast::Sender<Push>,
    /// The newest picture (JPEG) of what is under the drawing, for web remotes.
    picture: watch::Sender<Picture>,
    /// The last on-screen notice and how many there have been, so a reader can tell a new one.
    notice: Arc<Mutex<(u64, String)>>,
    /// How many controller commands have changed the show, so the app knows when to read it.
    revision: Arc<std::sync::atomic::AtomicU64>,
}

/// A JPEG, or none while there is nothing to show but a plain color.
pub type Picture = Option<Arc<[u8]>>;

impl Hub {
    pub fn new(show: Show) -> Self {
        let (tx, _) = broadcast::channel(256);
        Hub { show: Arc::new(Mutex::new(show)), tx, picture: watch::Sender::new(None), notice: Arc::default(), revision: Arc::default() }
    }

    /// Puts a few words on the operator's screen, as 1.x does; never in NDI or Syphon.
    pub fn notify(&self, text: String) {
        let mut notice = self.notice.lock().unwrap_or_else(|e| e.into_inner());
        *notice = (notice.0 + 1, text);
    }

    pub fn notice(&self) -> (u64, String) {
        self.notice.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn revision(&self) -> u64 {
        self.revision.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Push> {
        self.tx.subscribe()
    }

    /// Watches the picture; the engine only makes one while somebody does.
    pub fn pictures(&self) -> watch::Receiver<Picture> {
        self.picture.subscribe()
    }

    pub fn picture_wanted(&self) -> bool {
        self.picture.receiver_count() > 0
    }

    pub fn put_picture(&self, picture: Picture) {
        self.picture.send_if_modified(|old| {
            let changed = old.is_some() || picture.is_some();
            *old = picture;
            changed
        });
    }

    /// A short look at the show, for drawing a frame or building a status. Keep the lock brief.
    pub fn show(&self) -> MutexGuard<'_, Show> {
        self.show.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn after(&self, before: &EventState, after: &EventState, changed: bool) {
        if !changed {
            return;
        }
        for (name, detail) in protocol::events(before, after) {
            let _ = self.tx.send(Push::Event(name, detail));
        }
        let _ = self.tx.send(Push::Changed);
    }

    /// Sends events that came from outside the show, then a fresh status.
    pub(crate) fn emit(&self, events: Vec<(&'static str, Value)>) {
        for (name, detail) in events {
            let _ = self.tx.send(Push::Event(name, detail));
        }
        let _ = self.tx.send(Push::Changed);
    }

    /// A web remote's line starting or ending. Not for each point, which would flood listeners.
    pub(crate) fn draw<T>(&self, change: impl FnOnce(&mut Show) -> T) -> T {
        let mut show = self.show();
        let before = EventState::of(&show);
        let result = change(&mut show);
        let after = EventState::of(&show);
        drop(show);
        self.after(&before, &after, true);
        result
    }

    /// Puts a saved show on screen in place of this one. Outputs that are covered stay covered.
    pub fn replace(&self, mut next: Show) {
        let mut show = self.show();
        let before = EventState::of(&show);
        next.blank = show.blank;
        // The logo is the organization's: a show saved without one leaves it.
        if next.logo.is_empty() {
            next.logo = show.logo.clone();
        }
        // Stroke ids go on from here, so a web remote can't take a new line for an old one.
        next.ink = Ink { next_id: show.ink.next_id, ..Default::default() };
        *show = next;
        let after = EventState::of(&show);
        drop(show);
        self.revision.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.after(&before, &after, true);
    }

    /// Runs a command from any input.
    pub fn apply(&self, cmd: Command) -> Result<Applied, CommandError> {
        // 1.x's words, said even when there was nothing to clear or undo.
        let words: Option<fn(&Show) -> String> = match cmd {
            Command::InkClear {} => Some(|_| "Cleared".into()),
            Command::InkUndo {} => Some(|_| "Undo".into()),
            Command::InkHide {} | Command::InkShow {} | Command::InkToggle {} => {
                Some(|s| if s.ink.hidden { "Drawing hidden" } else { "Drawing shown" }.into())
            }
            Command::PenSet { .. } | Command::PenNext {} | Command::PenPrev {} => Some(|s| format!("Pen: {}", PENS[s.pen].name)),
            _ => None,
        };
        let mut show = self.show();
        let before = EventState::of(&show);
        let r = show.apply(cmd);
        let after = EventState::of(&show);
        let said = words.filter(|_| r.is_ok()).map(|w| w(&show));
        drop(show);
        if let Some(said) = said {
            self.notify(said);
        }
        self.after(&before, &after, matches!(r, Ok(Applied::Changed)));
        r
    }

    /// Runs a protocol 1 `cmd` message and returns its `result` message.
    pub fn handle_protocol(&self, text: &str) -> Option<Value> {
        let mut show = self.show();
        let before = EventState::of(&show);
        let reply = protocol::handle(&mut show, text)?;
        let after = EventState::of(&show);
        drop(show);
        let changed = reply["ok"] == true && reply.get("already").is_none();
        if changed {
            self.revision.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        self.after(&before, &after, changed);
        Some(reply)
    }

    /// Moves fades on; called by the frame loop.
    pub fn tick(&self, dt_ms: u32) {
        let mut show = self.show();
        let fading = show.take.is_some();
        show.tick(dt_ms);
        if fading && show.take.is_none() {
            drop(show);
            let _ = self.tx.send(Push::Changed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_was_done() {
        let hub = Hub::new(Show::new());
        assert_eq!(hub.notice(), (0, String::new()));
        hub.apply(Command::PenSet { pen: Some(1), name: None }).unwrap();
        assert_eq!(hub.notice(), (1, format!("Pen: {}", PENS[1].name)));
        hub.apply(Command::InkToggle {}).unwrap();
        assert_eq!(hub.notice(), (2, "Drawing hidden".into()));
        hub.apply(Command::InkClear {}).unwrap();
        assert_eq!(hub.notice(), (3, "Cleared".into()));
        assert!(hub.apply(Command::PenSet { pen: Some(99), name: None }).is_err());
        assert_eq!(hub.notice().0, 3);
    }
}
