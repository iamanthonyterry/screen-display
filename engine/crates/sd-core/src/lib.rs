//! The Screen Display show model.
//!
//! Everything the app shows lives in a [`Show`]: scenes made of layers, one shared writing
//! surface (the ink), and which scene is on air. Every input (the native interface, MIDI, the
//! iPad remote, Canopy, Beam) changes it only by sending a [`Command`] to [`Show::apply`], so they
//! all behave the same. This crate does no I/O and knows nothing about the GPU.

pub mod color;
pub mod command;
pub mod cue;
pub mod frame;
pub mod ink;
pub mod layer;
pub mod pens;
pub mod protocol;
pub mod quiz;
pub mod show;

pub use color::Rgba;
pub use command::{Applied, Command, CommandError};
pub use cue::Cue;
pub use frame::{LatestFrame, PixelLayout, VideoFrame};
pub use ink::{Ink, Point, Stroke};
pub use layer::{Background, Fit, Layer, LayerKind, Rect};
pub use pens::{PENS, Pen};
pub use show::{Blank, Scene, Show, SourceDef, SourceKind, Take, ViewMode};

/// The fixed frame every scene is laid out in. Outputs scale it to their own size, so a stroke
/// drawn on a 1080p preview lands in the same place on a 4K output.
pub const FRAME_W: f32 = 1920.0;
pub const FRAME_H: f32 = 1080.0;
