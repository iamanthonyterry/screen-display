use std::fs;
use std::path::PathBuf;

use sd_core::Show;
use sd_core::layer::{Background, LayerKind};
use sd_core::show::{AreaSide, AreaWidth};
use sd_store::*;

/// Made by 1.1.1's own `settings-export.js`, with the PIN 4821.
const EXPORT: &str = include_str!("export-1.1.1.json");

fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("sd-store-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn background(show: &Show) -> &Background {
    show.scenes[0]
        .layers
        .iter()
        .find_map(|l| match &l.kind {
            LayerKind::Background(b) => Some(b),
            _ => None,
        })
        .unwrap()
}

#[test]
fn imports_1x_on_first_run_then_keeps_its_own() {
    let dir = folder("import");
    fs::write(dir.join(EXPORT_FILE), EXPORT).unwrap();
    let (mut settings, show) = load(&dir).unwrap();
    assert_eq!((settings.control_on, settings.control_port, settings.control_key.as_str()), (true, 9000, "ABCDEFGHJKMN"));
    assert_eq!((settings.ndi_size.as_str(), settings.remote_on, settings.midi_in.as_str()), ("4k", true, "Pad"));
    assert_eq!(settings.midi_map["undo"], Some(36));
    assert_eq!(settings.midi_map["clear"], None);
    let pin = settings.remote_pin.clone().unwrap();
    assert!(pin.matches("4821"), "a PIN hashed by 1.x must still work");
    assert!(!pin.matches("4822"));
    assert_eq!((show.pen, show.size, show.custom_color.to_hex().as_str()), (3, 2.0, "#123456"));
    assert_eq!((show.area_width, show.area_side), (AreaWidth::Half, AreaSide::Right));
    assert!(matches!(background(&show), Background::Blank { color } if color.to_hex() == "#00ff00"));

    settings.control_port = 9100;
    save_settings(&dir, &settings).unwrap();
    save_show(&dir, &show).unwrap();
    let (again, saved) = load(&dir).unwrap();
    assert_eq!(again, settings, "the export is not read a second time");
    assert_eq!(saved, show);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn bad_files() {
    let dir = folder("bad");
    fs::write(dir.join(EXPORT_FILE), "{ nonsense").unwrap();
    assert_eq!(load(&dir).unwrap().0, Settings::default());
    fs::write(dir.join(SETTINGS_FILE), "{ nonsense").unwrap();
    assert!(load(&dir).is_err(), "our own damaged file is reported, not overwritten");
    assert!(parse_export(r#"{"kind":"something else"}"#).is_none());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn an_export_that_appears_later_is_still_imported() {
    let dir = folder("late");
    let (mut settings, show) = load(&dir).unwrap();
    settings.control_key = "MMMMMMMMMMMM".into();
    settings.control_port = 9200;
    save_settings(&dir, &settings).unwrap();
    save_show(&dir, &show).unwrap();
    fs::write(dir.join(EXPORT_FILE), EXPORT).unwrap();
    let (merged, show) = load(&dir).unwrap();
    assert!(merged.imported_1x);
    assert_eq!(merged.control_port, 9200, "changed in 2.0, so kept");
    assert_eq!(merged.control_key, "ABCDEFGHJKMN", "Canopy's existing pairing wins");
    assert_eq!(merged.ndi_size, "4k");
    assert_eq!(show.pen, 3);
    fs::remove_dir_all(dir).unwrap();
}
