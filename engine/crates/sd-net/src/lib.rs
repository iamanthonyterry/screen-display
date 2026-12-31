//! Screen Display's network side.
//!
//! - [`Hub`]: the one show every input shares. The native apps, MIDI, the iPad remote and Canopy
//!   all change it through the hub, so each of them sees the others' changes as status and events.
//! - [`control`]: the Canopy control connection, protocol 1 exactly as 1.1 serves it
//!   (screen-display PR 14, `docs/canopy-control.md`).

pub mod beam;
pub mod control;
pub mod host;
mod hub;
pub mod key;
pub mod remote;
pub use control::Client;

pub use control::{ControlConfig, ControlServer};
pub use hub::{Hub, Picture, Push};
pub use remote::{CheckPin, Page, RemoteConfig, RemoteServer, has_picture};
