use std::sync::{Arc, Mutex, MutexGuard};

use sd_core::protocol::{self, EventState};
use sd_core::{Applied, Command, CommandError, Show};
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
}

/// A JPEG, or none while there is nothing to show but a plain color.
pub type Picture = Option<Arc<[u8]>>;

impl Hub {
    pub fn new(show: Show) -> Self {
        let (tx, _) = broadcast::channel(256);
        Hub { show: Arc::new(Mutex::new(show)), tx, picture: watch::Sender::new(None) }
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

    /// Runs a command from any input.
    pub fn apply(&self, cmd: Command) -> Result<Applied, CommandError> {
        let mut show = self.show();
        let before = EventState::of(&show);
        let r = show.apply(cmd);
        let after = EventState::of(&show);
        drop(show);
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
