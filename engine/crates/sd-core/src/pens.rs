//! The pens, in the same order as 1.x `canvas.js`: MIDI notes and the Canopy `pen.set` command
//! pick pens by position, so the order must not change.

use crate::Rgba;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cap {
    Round,
    Butt,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pen {
    pub name: &'static str,
    pub color: Rgba,
    /// Line width in frame pixels (1920 wide) before the size setting.
    pub width: f32,
    pub alpha: f32,
    pub cap: Cap,
    /// Blur radius of the glow in frame pixels, 0 for none.
    pub glow: f32,
    pub custom: bool,
    pub eraser: bool,
}

const fn pen(name: &'static str, r: u8, g: u8, b: u8, width: f32, alpha: f32) -> Pen {
    Pen {
        name,
        color: Rgba::rgb(r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0),
        width,
        alpha,
        cap: Cap::Round,
        glow: 0.0,
        custom: false,
        eraser: false,
    }
}

pub const PENS: [Pen; 9] = [
    pen("Red marker", 0xff, 0x3b, 0x30, 6.0, 1.0),
    Pen { cap: Cap::Butt, ..pen("Highlighter", 0xff, 0xe6, 0x00, 30.0, 0.4) },
    pen("White chalk", 0xff, 0xff, 0xff, 5.0, 0.95),
    Pen { glow: 18.0, ..pen("Neon cyan", 0x00, 0xe5, 0xff, 5.0, 1.0) },
    pen("Green pen", 0x34, 0xc7, 0x59, 4.0, 1.0),
    pen("Blue brush", 0x0a, 0x84, 0xff, 16.0, 0.9),
    pen("Black pen", 0x00, 0x00, 0x00, 5.0, 1.0),
    Pen { custom: true, ..pen("Custom", 0xff, 0x00, 0xff, 5.0, 1.0) },
    Pen { eraser: true, ..pen("Eraser", 0x9a, 0x9a, 0x9a, 30.0, 1.0) },
];

pub const CUSTOM: usize = 7;
pub const ERASER: usize = 8;

/// Finds a pen by name, ignoring case, as the Canopy `pen.set` command allows.
pub fn by_name(name: &str) -> Option<usize> {
    PENS.iter().position(|p| p.name.eq_ignore_ascii_case(name.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn order_matches_1x() {
        assert_eq!(PENS[CUSTOM].name, "Custom");
        assert!(PENS[CUSTOM].custom);
        assert!(PENS[ERASER].eraser);
        assert_eq!(by_name("highlighter"), Some(1));
        assert_eq!(by_name("Nope"), None);
    }
}
