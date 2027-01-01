//! Layers: what a scene is made of, drawn bottom to top.

use serde::{Deserialize, Serialize};

use crate::{FRAME_H, FRAME_W, Rgba};

/// A box in frame pixels.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    pub const FULL: Rect = Rect { x: 0.0, y: 0.0, w: FRAME_W, h: FRAME_H };

    pub fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Rect { x, y, w, h }
    }

    /// Keeps the box at least partly on the frame and at least 8 pixels each way.
    pub fn clamped(self) -> Self {
        let w = self.w.clamp(8.0, FRAME_W * 4.0);
        let h = self.h.clamp(8.0, FRAME_H * 4.0);
        Rect { x: self.x.clamp(-w + 8.0, FRAME_W - 8.0), y: self.y.clamp(-h + 8.0, FRAME_H - 8.0), w, h }
    }
}

/// How a picture fills its box, with the names 1.x uses.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Fit {
    /// Whole picture shown, bars around it.
    #[default]
    Contain,
    /// Box filled, picture cropped evenly.
    Cover,
    /// Box filled, crop kept to one side (see [`Crop`]).
    Crop,
    /// Picture stretched to the box.
    Fill,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Crop {
    Left,
    Right,
    Top,
    Bottom,
    #[default]
    Center,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum Background {
    /// 1.x "blank": a plain color.
    Blank { color: Rgba },
    /// A picture kept in the settings folder, named by its file (never a path).
    Image {
        file: String,
        #[serde(default)]
        fit: Fit,
        #[serde(default)]
        crop: Crop,
    },
    /// Live video from one of the show's sources (a camera or an NDI source), by its id.
    Live {
        source: String,
        #[serde(default)]
        fit: Fit,
        #[serde(default)]
        crop: Crop,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LayerKind {
    Background(Background),
    /// The shared writing surface. `rect` is the drawing area (full, half or third width).
    Ink,
    /// A picture placed on the canvas, such as a logo.
    Image {
        file: String,
        #[serde(default)]
        fit: Fit,
    },
    /// Live video placed on the canvas, such as picture in picture.
    Live {
        source: String,
        #[serde(default)]
        fit: Fit,
        #[serde(default)]
        crop: Crop,
    },
    /// Words on the canvas: a title, or with `fill` a lower third.
    Text {
        text: String,
        #[serde(default = "white")]
        color: Rgba,
        /// Letter height in frame pixels.
        #[serde(default = "text_size")]
        size: f32,
        /// A box of this color behind the words.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fill: Option<Rgba>,
    },
    /// The time of day on this computer.
    Clock {
        #[serde(default = "white")]
        color: Rgba,
        #[serde(default = "text_size")]
        size: f32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fill: Option<Rgba>,
        #[serde(default)]
        seconds: bool,
        #[serde(default)]
        hour24: bool,
    },
    /// A countdown, or with `down` off a count up. Times are milliseconds; `since` is when it was
    /// last started (Unix time), absent while it is stopped.
    Timer {
        #[serde(default = "white")]
        color: Rgba,
        #[serde(default = "text_size")]
        size: f32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fill: Option<Rgba>,
        #[serde(default = "yes")]
        down: bool,
        /// Where a countdown starts, in seconds.
        #[serde(default = "five_minutes")]
        duration: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        since: Option<u64>,
        /// Time counted before the last start.
        #[serde(default)]
        held: u64,
    },
    /// Beam's join code: a QR code for the join address, with a caption.
    BeamJoin {
        #[serde(default = "join_caption")]
        caption: String,
    },
    /// Beam's quiz as the room sees it; nothing while no quiz runs.
    Quiz,
}

fn white() -> Rgba {
    Rgba::WHITE
}
fn text_size() -> f32 {
    96.0
}
fn five_minutes() -> u32 {
    300
}

pub const MAX_TEXT: usize = 2000;

/// What a timer shows at `now` (Unix milliseconds): a countdown rounds up, so it reads 0:00
/// only once the time is out.
pub fn timer_words(down: bool, duration: u32, since: Option<u64>, held: u64, now: u64) -> String {
    let counted = held.saturating_add(since.map_or(0, |s| now.saturating_sub(s)));
    let seconds = if down { (u64::from(duration) * 1000).saturating_sub(counted).div_ceil(1000) } else { counted / 1000 };
    let (h, m, s) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m}:{s:02}") }
}

fn join_caption() -> String {
    "Scan to join".into()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Layer {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub kind: LayerKind,
    pub rect: Rect,
    #[serde(default = "one")]
    pub opacity: f32,
    #[serde(default = "yes")]
    pub visible: bool,
    #[serde(default)]
    pub locked: bool,
}

fn one() -> f32 {
    1.0
}
fn yes() -> bool {
    true
}

impl Layer {
    pub fn new(id: impl Into<String>, name: impl Into<String>, kind: LayerKind, rect: Rect) -> Self {
        Layer { id: id.into(), name: name.into(), kind, rect, opacity: 1.0, visible: true, locked: false }
    }

    pub fn is_ink(&self) -> bool {
        matches!(self.kind, LayerKind::Ink)
    }
}

#[cfg(test)]
mod timer_tests {
    use super::timer_words;

    #[test]
    fn counts_down_and_up_from_the_time_it_was_started() {
        assert_eq!(timer_words(true, 300, None, 0, 0), "5:00");
        // Rounds up: it reads 0:00 only when the time is out.
        assert_eq!(timer_words(true, 300, Some(1_000), 0, 1_001), "5:00");
        assert_eq!(timer_words(true, 300, Some(1_000), 60_000, 61_000), "3:00");
        assert_eq!(timer_words(true, 300, Some(0), 0, 900_000), "0:00");
        assert_eq!(timer_words(false, 0, Some(0), 0, 3_725_500), "1:02:05");
    }
}
