//! What is kept between runs: `settings.json` and `show.json` in the folder 1.x already uses, and
//! the one-time import of the `settings-export.json` that 1.1.1 writes there.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use sd_core::layer::{Background, Crop, Fit};
use sd_core::show::{AreaSide, AreaWidth};
use sd_core::{Command, PENS, Rgba, Show, SourceDef, SourceKind};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

mod import;
pub use import::{EXPORT_FILE, Imported, parse_export};

pub const SETTINGS_FILE: &str = "settings.json";
pub const SHOW_FILE: &str = "show.json";

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("{0}: {1}")]
    Io(PathBuf, io::Error),
    #[error("{0} can't be read ({1}); move it away to start fresh")]
    Unreadable(PathBuf, String),
}

/// A PIN as 1.1.1 and 2.0 keep it: scrypt (Node's defaults) over a salt used as its hex text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PinHash {
    pub salt: String,
    pub hash: String,
}

impl PinHash {
    pub fn matches(&self, pin: &str) -> bool {
        let Ok(want) = hex::decode(&self.hash) else { return false };
        let mut got = [0u8; 32];
        let params = scrypt::Params::new(14, 8, 1, 32).expect("fixed scrypt parameters");
        if want.len() != got.len() || scrypt::scrypt(pin.as_bytes(), self.salt.as_bytes(), &params, &mut got).is_err() {
            return false;
        }
        // Compared in constant time.
        want.iter().zip(got).fold(0, |d, (a, b)| d | (a ^ b)) == 0
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub control_on: bool,
    pub control_port: u16,
    /// Canopy pairing key, empty until one is made.
    pub control_key: String,
    pub ndi_size: String,
    pub remote_on: bool,
    pub remote_port: u16,
    pub remote_pin: Option<PinHash>,
    /// Action name to MIDI note, `null` where a 1.x user cleared it.
    pub midi_map: BTreeMap<String, Option<u8>>,
    pub midi_in: String,
    pub notify: bool,
    pub notes_side: String,
    pub web_pens: Option<Vec<usize>>,
    pub web_tools: Option<Vec<String>>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            control_on: false,
            control_port: 8791,
            control_key: String::new(),
            ndi_size: "1080".into(),
            remote_on: false,
            remote_port: 8090,
            remote_pin: None,
            midi_map: BTreeMap::new(),
            midi_in: String::new(),
            notify: false,
            notes_side: "right".into(),
            web_pens: None,
            web_tools: None,
        }
    }
}

/// The settings folder 1.x uses: `screen-display` under the system's app data folder.
pub fn default_dir() -> Option<PathBuf> {
    let base = if cfg!(target_os = "windows") {
        PathBuf::from(std::env::var_os("APPDATA")?)
    } else if cfg!(target_os = "macos") {
        PathBuf::from(std::env::var_os("HOME")?).join("Library/Application Support")
    } else {
        PathBuf::from(std::env::var_os("HOME")?).join(".config")
    };
    Some(base.join("screen-display"))
}

/// `None` when there is no file. A file that can't be understood is an error, never replaced.
fn read<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, StoreError> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| StoreError::Unreadable(path.into(), e.to_string())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(StoreError::Io(path.into(), e)),
    }
}

/// Written beside the file and renamed over it, so a crash never leaves half a file. Only the
/// owner can read it: it holds the pairing key.
fn write<T: Serialize>(path: &Path, value: &T) -> Result<(), StoreError> {
    let io_err = |e| StoreError::Io(path.into(), e);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(io_err)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let text = serde_json::to_string_pretty(value).map_err(|e| io_err(e.into()))?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&tmp).map_err(io_err)?;
    io::Write::write_all(&mut file, text.as_bytes()).map_err(io_err)?;
    file.sync_all().map_err(io_err)?;
    fs::rename(&tmp, path).map_err(io_err)
}

/// Loads what was saved. On the first run of 2.0 there is nothing, and the 1.x export is used.
pub fn load(dir: &Path) -> Result<(Settings, Show), StoreError> {
    let settings: Option<Settings> = read(&dir.join(SETTINGS_FILE))?;
    let show: Option<Show> = read(&dir.join(SHOW_FILE))?;
    if let Some(settings) = settings {
        return Ok((settings, show.map_or_else(Show::new, Show::repaired)));
    }
    // A damaged export must not stop 2.0 from starting: it is 1.x's file, and stays as it is.
    let imported = fs::read_to_string(dir.join(EXPORT_FILE)).ok().and_then(|t| parse_export(&t));
    let Imported { settings, show: from_1x } = imported.unwrap_or_default();
    Ok((settings, show.map_or(from_1x, Show::repaired)))
}

pub fn save_settings(dir: &Path, settings: &Settings) -> Result<(), StoreError> {
    write(&dir.join(SETTINGS_FILE), settings)
}

pub fn save_show(dir: &Path, show: &Show) -> Result<(), StoreError> {
    write(&dir.join(SHOW_FILE), show)
}
