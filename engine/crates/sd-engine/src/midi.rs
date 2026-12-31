//! MIDI control, as 1.x has it: a note-on runs whatever action that note is bound to, an action
//! can learn a new note, and one input or all of them are listened to.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::Duration;

use midir::{MidiInput, MidiInputConnection};
use sd_core::Command;
use sd_core::pens::PENS;
use sd_net::Hub;
use sd_store::Settings;

const CLIENT: &str = "Screen Display";

/// An action a note can be bound to, with 1.x's name, label and default note.
pub struct Action {
    pub id: String,
    pub label: String,
    pub default: Option<u8>,
    command: Command,
}

pub fn actions() -> Vec<Action> {
    let fixed = [
        ("clear", "Clear drawing", Some(60), Command::InkClear {}),
        ("toggleHide", "Hide / show", Some(61), Command::InkToggle {}),
        ("hide", "Hide only", None, Command::InkHide {}),
        ("show", "Show only", None, Command::InkShow {}),
        ("nextPen", "Next pen", Some(62), Command::PenNext {}),
        ("prevPen", "Previous pen", Some(63), Command::PenPrev {}),
        ("undo", "Undo stroke", Some(70), Command::InkUndo {}),
        ("go", "Go (next cue)", None, Command::CueGo {}),
        ("back", "Back (previous cue)", None, Command::CueBack {}),
    ];
    let pens = PENS.iter().enumerate().map(|(i, pen)| Action {
        id: format!("pen{i}"),
        label: format!("Pen {}: {}", i + 1, pen.name),
        default: (i < 6).then(|| 64 + i as u8),
        command: Command::PenSet { pen: Some(i), name: None },
    });
    fixed
        .into_iter()
        .map(|(id, label, default, command)| Action { id: id.into(), label: label.into(), default, command })
        .chain(pens)
        .collect()
}

#[derive(Clone, Debug, Default)]
pub struct Status {
    /// Names of the inputs plugged in.
    pub inputs: Vec<String>,
    /// The input listened to by name; empty or unknown means all of them.
    pub input: String,
    pub last_note: Option<u8>,
    /// The action waiting for a note, empty when none is.
    pub learning: String,
    /// Each action's note, in the order of [`actions`].
    pub notes: Vec<Option<u8>>,
    /// Goes up with every note-on, so a reader knows to look at the show again.
    pub heard: u64,
    pub error: String,
}

#[derive(Default)]
struct Live {
    inputs: Vec<String>,
    last_note: Option<u8>,
    learning: String,
    heard: u64,
    error: String,
    /// Why the last look at the inputs failed; replaced on each look.
    open_error: String,
}

/// The note map and what the inputs last did; no hardware in here.
pub(crate) struct Map {
    hub: Hub,
    dir: PathBuf,
    pub(crate) settings: Mutex<Settings>,
    live: Mutex<Live>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// As 1.x writes it: C4 (60).
fn note_name(note: u8) -> String {
    const NAMES: [&str; 12] = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
    format!("{}{} ({note})", NAMES[usize::from(note % 12)], i32::from(note / 12) - 1)
}

/// The note bound to an action. An empty map means nothing was ever changed.
fn note_of(map: &BTreeMap<String, Option<u8>>, action: &Action) -> Option<u8> {
    if map.is_empty() { action.default } else { map.get(&action.id).copied().flatten() }
}

impl Map {
    pub(crate) fn new(hub: Hub, dir: PathBuf, settings: Settings) -> Self {
        Map { hub, dir, settings: Mutex::new(settings), live: Mutex::default() }
    }

    /// One message from any input: only a note-on with some velocity counts.
    pub(crate) fn message(&self, bytes: &[u8]) {
        let [status, note, velocity, ..] = *bytes else { return };
        if status & 0xf0 != 0x90 || velocity == 0 {
            return;
        }
        let learning = {
            let mut live = lock(&self.live);
            live.last_note = Some(note);
            live.heard += 1;
            std::mem::take(&mut live.learning)
        };
        if !learning.is_empty() {
            self.bind(&learning, Some(note));
            self.hub.notify(format!("Bound {}", note_name(note)));
            return;
        }
        let bound: Vec<Command> = {
            let settings = lock(&self.settings);
            actions().into_iter().filter(|a| note_of(&settings.midi_map, a) == Some(note)).map(|a| a.command).collect()
        };
        for command in bound {
            if let Err(e) = self.hub.apply(command) {
                lock(&self.live).error = e.to_string();
            }
        }
    }

    pub(crate) fn learn(&self, action: &str) {
        lock(&self.live).learning = action.to_string();
    }

    /// Gives an action a note (taking it from any other) or takes its note away, and saves.
    pub(crate) fn bind(&self, action: &str, note: Option<u8>) {
        let mut settings = lock(&self.settings);
        if settings.midi_map.is_empty() {
            settings.midi_map = actions().into_iter().map(|a| (a.id, a.default)).collect();
        }
        if note.is_some() {
            settings.midi_map.values_mut().filter(|n| **n == note).for_each(|n| *n = None);
        }
        settings.midi_map.insert(action.to_string(), note);
        self.save(&settings);
    }

    pub(crate) fn select(&self, input: &str) {
        self.change(|s| s.midi_in = input.to_string());
    }

    /// Changes a setting and saves them all.
    pub(crate) fn change(&self, edit: impl FnOnce(&mut Settings)) {
        let mut settings = lock(&self.settings);
        edit(&mut settings);
        self.save(&settings);
    }

    fn save(&self, settings: &Settings) {
        if let Err(e) = sd_store::save_settings(&self.dir, settings) {
            lock(&self.live).error = e.to_string();
        }
    }

    pub(crate) fn status(&self) -> Status {
        let (input, notes) = {
            let s = lock(&self.settings);
            (s.midi_in.clone(), actions().iter().map(|a| note_of(&s.midi_map, a)).collect())
        };
        let l = lock(&self.live);
        Status {
            inputs: l.inputs.clone(),
            input,
            last_note: l.last_note,
            learning: l.learning.clone(),
            notes,
            heard: l.heard,
            error: if l.open_error.is_empty() { l.error.clone() } else { l.open_error.clone() },
        }
    }
}

/// Keeps the wanted inputs open, looking once a second for ones plugged in or pulled out.
pub(crate) struct Listener {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Listener {
    pub(crate) fn start(map: Arc<Map>) -> Self {
        // CoreMIDI reports devices that come and go to the run loop of the thread that made the
        // process's first client, so make one here, on the app's main thread.
        // It is kept for as long as we listen: macOS may shut MIDI down for a process that
        // disposes of its last client.
        let first = MidiInput::new(CLIENT);
        if let Err(e) = &first {
            lock(&map.live).error = e.to_string();
        }
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let thread = std::thread::spawn(move || {
            let _first = first;
            let mut open: HashMap<String, MidiInputConnection<()>> = HashMap::new();
            while !stopped.load(Ordering::Relaxed) {
                scan(&map, &mut open);
                std::thread::park_timeout(Duration::from_secs(1));
            }
        });
        Listener { stop, thread: Some(thread) }
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            t.thread().unpark();
            let _ = t.join();
        }
    }
}

fn scan(map: &Arc<Map>, open: &mut HashMap<String, MidiInputConnection<()>>) {
    let failed = |e: String| lock(&map.live).open_error = e;
    let midi = match MidiInput::new(CLIENT) {
        Ok(midi) => midi,
        Err(e) => return failed(format!("MIDI is not available: {e}")),
    };
    let mut error = String::new();
    let ports: Vec<_> = midi.ports().into_iter().filter_map(|p| Some((midi.port_name(&p).ok()?, p))).collect();
    lock(&map.live).inputs = ports.iter().map(|(name, _)| name.clone()).collect();
    let chosen = lock(&map.settings).midi_in.clone();
    // 1.x stored the browser's id for an input, which means nothing here: unknown means all.
    let all = !ports.iter().any(|(name, _)| *name == chosen);
    let wanted: Vec<_> = ports.into_iter().filter(|(name, _)| all || *name == chosen).collect();
    open.retain(|id, _| wanted.iter().any(|(_, p)| p.id() == *id));
    for (name, port) in wanted {
        if open.contains_key(&port.id()) {
            continue;
        }
        let midi = match MidiInput::new(CLIENT) {
            Ok(midi) => midi,
            Err(e) => return failed(format!("MIDI is not available: {e}")),
        };
        let map_in = map.clone();
        match midi.connect(&port, CLIENT, move |_, bytes, ()| map_in.message(bytes), ()) {
            Ok(connection) => _ = open.insert(port.id(), connection),
            Err(e) => error = format!("{name} could not be opened: {e}"),
        }
    }
    failed(error);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_run_actions_and_can_be_learned() {
        let dir = std::env::temp_dir().join(format!("sd-midi-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (settings, show) = sd_store::load(&dir).unwrap();
        let hub = Hub::new(show);
        let map = Map::new(hub.clone(), dir.clone(), settings);
        map.message(&[0x90, 66, 100]); // default: third pen
        assert_eq!(hub.show().pen, 2);
        map.message(&[0x90, 62, 0]); // no velocity is a note-off
        map.message(&[0x80, 62, 100]);
        assert_eq!(hub.show().pen, 2);
        map.message(&[0x93, 62, 1]); // any channel
        assert_eq!(hub.show().pen, 3);

        map.learn("undo");
        map.message(&[0x90, 62, 100]); // learned, not run
        assert_eq!(hub.show().pen, 3);
        let notes = map.status().notes;
        let at = |id: &str| notes[actions().iter().position(|a| a.id == id).unwrap()];
        assert_eq!((at("undo"), at("nextPen"), at("clear")), (Some(62), None, Some(60)));

        map.bind("clear", None);
        let (saved, _) = sd_store::load(&dir).unwrap();
        assert_eq!((saved.midi_map["undo"], saved.midi_map["clear"]), (Some(62), None));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
