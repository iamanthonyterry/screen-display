//! The writing surface: one set of strokes shared by every scene, as 1.x had one drawing.

use serde::{Deserialize, Serialize};

use crate::Rgba;
use crate::pens::{Cap, PENS};

/// A point in frame pixels (1920 by 1080), with pen pressure 0 to 1 (1 when the device has none).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f32,
    pub y: f32,
    #[serde(default = "full_pressure")]
    pub p: f32,
}

fn full_pressure() -> f32 {
    1.0
}

impl Point {
    pub fn new(x: f32, y: f32) -> Self {
        Point { x, y, p: 1.0 }
    }
}

/// A finished or growing stroke. It keeps its own color and width, so changing pens later does
/// not repaint what is already drawn.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Stroke {
    /// Unique in the show, given when the stroke starts (0 only in an old file). The renderer
    /// uses it to keep each stroke's shape between frames.
    #[serde(default)]
    pub id: u64,
    pub color: Rgba,
    pub width: f32,
    pub alpha: f32,
    pub round: bool,
    pub glow: f32,
    pub erase: bool,
    pub points: Vec<Point>,
}

impl Stroke {
    /// A stroke with the given pen, the size setting and the custom color applied.
    pub fn with_pen(pen: usize, size: f32, custom: Rgba) -> Self {
        let p = PENS[pen.min(PENS.len() - 1)];
        Stroke {
            id: 0,
            color: if p.custom { custom } else { p.color },
            width: p.width * size,
            alpha: p.alpha,
            round: p.cap == Cap::Round,
            glow: p.glow,
            erase: p.eraser,
            points: Vec::new(),
        }
    }
}

pub const MAX_STROKES: usize = 5000;
pub const MAX_POINTS: usize = 20_000;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Ink {
    pub strokes: Vec<Stroke>,
    /// The stroke being drawn right now, if any. Drawn on top until it ends.
    #[serde(skip)]
    pub live: Option<Stroke>,
    /// Lines web remotes are drawing right now, any number at once.
    #[serde(skip)]
    pub remote: Vec<Stroke>,
    pub hidden: bool,
    /// Strokes taken off by undo, for redo. Cleared by any new stroke.
    #[serde(skip)]
    pub undone: Vec<Stroke>,
    #[serde(skip)]
    pub next_id: u64,
}

impl Ink {
    /// Gives every finished stroke without an id (from a file) its own.
    pub fn number_strokes(&mut self) {
        let mut next = self.strokes.iter().map(|s| s.id).max().unwrap_or(0).max(self.next_id);
        let mut seen = std::collections::HashSet::new();
        for s in &mut self.strokes {
            if s.id == 0 || !seen.insert(s.id) {
                next += 1;
                s.id = next;
                seen.insert(next);
            }
        }
        self.next_id = next;
    }

    /// Finishes a stroke: numbers it and adds it to the drawing.
    pub fn commit(&mut self, mut s: Stroke) {
        if s.id == 0 {
            self.next_id += 1;
            s.id = self.next_id;
        }
        self.strokes.push(s);
    }

    /// Strokes to draw, oldest first, including the one being drawn.
    pub fn visible(&self) -> impl Iterator<Item = &Stroke> {
        self.strokes.iter().chain(&self.remote).chain(&self.live)
    }
}
