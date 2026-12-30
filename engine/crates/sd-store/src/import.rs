//! Reads the export 1.1.1 writes (`settings-export.js`). Each value is taken on its own, so one
//! bad value never loses the rest.

use super::*;

pub const EXPORT_FILE: &str = "settings-export.json";

pub struct Imported {
    pub settings: Settings,
    pub show: Show,
}

impl Default for Imported {
    fn default() -> Self {
        Imported { settings: Settings::default(), show: Show::new() }
    }
}

/// `None` when the text isn't a 1.x settings export.
pub fn parse_export(text: &str) -> Option<Imported> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    if v["kind"] != "screen-display-settings" {
        return None;
    }
    fn get<T: DeserializeOwned>(v: &serde_json::Value) -> Option<T> {
        serde_json::from_value(v.clone()).ok()
    }
    let Imported { mut settings, mut show } = Imported::default();
    // 1.x writes a null canvas until its Canvas has been opened; look again after that.
    settings.imported_1x = v["canvas"].is_object();
    let (launcher, c) = (&v["launcher"], &v["canvas"]);

    let control = &launcher["control"];
    settings.control_on = control["on"] == true;
    settings.control_port = get(&control["port"]).unwrap_or(settings.control_port);
    settings.control_key = get(&control["key"]).unwrap_or_default();
    settings.ndi_size = get(&launcher["ndiSize"]).unwrap_or(settings.ndi_size);

    settings.remote_on = c["remoteOn"] == true;
    settings.remote_port = get(&c["remotePort"]).unwrap_or(settings.remote_port);
    settings.remote_pin = get(&c["remotePin"]);
    settings.midi_map = get(&c["midiMap"]).unwrap_or_default();
    settings.notify = c["notify"] != false;
    settings.notes_side = get(&c["notesSide"]).unwrap_or(settings.notes_side);
    settings.web_pens = get(&c["webPens"]);
    settings.web_tools = get(&c["webTools"]);

    show.pen = get::<usize>(&c["pen"]).filter(|p| *p < PENS.len()).unwrap_or(show.pen);
    show.size = get::<f32>(&c["size"]).map_or(show.size, |s| s.clamp(0.5, 3.0));
    show.custom_color = get::<Rgba>(&c["customColor"]).unwrap_or(show.custom_color);

    // 1.x stores the width as a fraction of the frame.
    let width = get::<f32>(&c["areaWidth"]).map(|w| match w {
        w if w > 0.75 => AreaWidth::Full,
        w if w > 0.4 => AreaWidth::Half,
        _ => AreaWidth::Third,
    });
    let side = get::<AreaSide>(&c["areaSide"]);
    let _ = show.apply(Command::AreaSet { width, side });

    let fit = get::<Fit>(&c["fit"]).unwrap_or_default();
    let crop = get::<Crop>(&c["crop"]).unwrap_or(Crop::Left);
    let background = if c["bgMode"] == "blank" {
        Some(Background::Blank { color: get(&c["bgColor"]).unwrap_or(Rgba::BLACK) })
    } else if c["cam"].is_string() {
        // 1.x names a camera by a browser id that means nothing here, so this is the first camera.
        show.sources.push(SourceDef { id: "cam".into(), name: "Camera".into(), kind: SourceKind::Camera { device: "0".into() } });
        Some(Background::Live { source: "cam".into(), fit, crop })
    } else {
        None
    };
    if let (Some(background), Some(slot)) = (background, show.scenes[0].background_mut()) {
        *slot = background;
    }
    Some(Imported { settings, show })
}

#[cfg(test)]
mod canvas_tests {
    use super::*;

    #[test]
    fn an_export_without_canvas_settings_is_read_again() {
        let export = |canvas: &str| parse_export(&format!(r#"{{"kind":"screen-display-settings","canvas":{canvas}}}"#)).unwrap();
        assert!(!export("null").settings.imported_1x);
        assert!(export("{}").settings.imported_1x);
    }
}
