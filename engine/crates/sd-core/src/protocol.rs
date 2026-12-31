//! Canopy control protocol 1, the message side only (no sockets).
//!
//! Defined in screen-display PR 14, `docs/canopy-control.md`. 2.0 keeps every command name,
//! argument, status field and event, and only adds optional fields.

use serde::Deserialize;
use serde_json::{Value, json};

use crate::layer::{Background, Fit, LayerKind};
use crate::pens::PENS;
use crate::show::{AreaSide, AreaWidth};
use crate::{Applied, Command, CommandError, Show};

pub const PROTOCOL: u32 = 1;

/// A `{ "t": "cmd", "id", "c", ...args }` message.
#[derive(Debug, Deserialize)]
struct CmdEnvelope {
    t: String,
    #[serde(default)]
    c: Value,
}

/// Protocol 1 commands that 2.0 knows but can't do yet: they answer with a clear error, not
/// "Unknown command", so Canopy can say what is missing.
pub const NOT_YET: &[&str] = &[
    "canvas.output",
    "ndi.size",
    "notes.set",
    "notes.clear",
    "notes.size",
    "notes.side",
    "remote.set",
    "beam.open",
    "beam.close",
    "beam.mode",
    "beam.color",
    "beam.start",
    "beam.stop",
    "beam.flash",
    "beam.output",
];

/// The id of a command as protocol 1 echoes it: a string of at most 64 characters.
pub fn command_id(raw: &Value) -> String {
    match raw.get("id") {
        Some(Value::String(s)) => s.chars().take(64).collect(),
        Some(Value::Number(n)) => n.to_string().chars().take(64).collect(),
        _ => String::new(),
    }
}

/// The command name of a `cmd` message, if it is one.
pub fn command_name(text: &str) -> Option<String> {
    let env: CmdEnvelope = serde_json::from_str(text).ok()?;
    (env.t == "cmd").then(|| env.c.as_str().unwrap_or("").to_string())
}

/// Runs one client message against the show and returns the `result` message to send back.
/// Returns `None` for a message that is not a command (the connection handles `ping`, `auth`,
/// `status.get` and the preview commands).
pub fn handle(show: &mut Show, text: &str) -> Option<Value> {
    let raw: Value = serde_json::from_str(text).ok()?;
    let env: CmdEnvelope = serde_json::from_value(raw.clone()).ok()?;
    if env.t != "cmd" {
        return None;
    }
    let id = Value::String(command_id(&raw));
    if let Some(c) = env.c.as_str()
        && NOT_YET.contains(&c)
    {
        return Some(json!({ "t": "result", "id": id, "ok": false, "error": format!("{c} is not available in 2.0 yet") }));
    }
    let reply = match serde_json::from_value::<Command>(raw) {
        Ok(cmd) => match show.apply(cmd) {
            Ok(Applied::Changed) => json!({ "t": "result", "id": id, "ok": true }),
            Ok(Applied::Already) => json!({ "t": "result", "id": id, "ok": true, "already": true }),
            Err(e) => json!({ "t": "result", "id": id, "ok": false, "error": e.to_string() }),
        },
        Err(e) => {
            let msg = e.to_string();
            let err = if msg.contains("unknown variant") { "Unknown command".to_string() } else { CommandError::BadArgs(msg).to_string() };
            json!({ "t": "result", "id": id, "ok": false, "error": err })
        }
    };
    Some(reply)
}

fn fit_name(f: Fit) -> &'static str {
    match f {
        Fit::Contain => "contain",
        Fit::Cover => "cover",
        Fit::Crop => "crop",
        Fit::Fill => "fill",
    }
}

/// The `canvas` part of protocol 1's status, from the scene on air.
pub fn canvas_status(show: &Show) -> Value {
    let pen = &PENS[show.pen];
    let color = if pen.custom { show.custom_color } else { pen.color };
    let bg = show.scene(&show.program).and_then(|s| {
        s.layers.iter().find_map(|l| match &l.kind {
            LayerKind::Background(b) => Some(b.clone()),
            _ => None,
        })
    });
    let background = match bg {
        Some(Background::Blank { color }) => {
            json!({ "mode": "blank", "color": color, "fit": "contain", "crop": "center", "camera": "", "cameraLive": false })
        }
        Some(Background::Image { file, fit, crop }) => json!({
            "mode": "image", "file": file, "color": "#000000", "fit": fit_name(fit),
            "crop": serde_json::to_value(crop).unwrap_or(Value::Null), "camera": "", "cameraLive": false
        }),
        Some(Background::Live { source, fit, crop }) => {
            let (mode, camera) = match show.source(&source).map(|s| &s.kind) {
                Some(crate::SourceKind::Camera { device }) => ("camera", device.clone()),
                _ => ("live", String::new()),
            };
            json!({
                "mode": mode, "source": source, "color": "#000000", "fit": fit_name(fit),
                "crop": serde_json::to_value(crop).unwrap_or(Value::Null), "camera": camera, "cameraLive": false
            })
        }
        None => json!({ "mode": "blank", "color": "#000000", "fit": "contain", "crop": "center", "camera": "", "cameraLive": false }),
    };
    let width = match show.area_width {
        AreaWidth::Full => "full",
        AreaWidth::Half => "half",
        AreaWidth::Third => "third",
    };
    let side = match show.area_side {
        AreaSide::Left => "left",
        AreaSide::Center => "center",
        AreaSide::Right => "right",
    };
    json!({
        "open": true,
        "ready": true,
        "hidden": show.ink.hidden,
        "pen": { "index": show.pen, "name": pen.name, "color": color, "eraser": pen.eraser, "custom": pen.custom },
        "pens": PENS.iter().map(|p| json!({ "name": p.name, "color": p.color, "eraser": p.eraser, "custom": p.custom })).collect::<Vec<_>>(),
        "size": show.size,
        "strokes": show.ink.strokes.len(),
        "area": { "width": width, "side": side },
        "background": background,
        // new in 2.0, optional for protocol 1 clients
        "view": show.view,
        "live": show.live,
        "program": show.program,
        "preview": show.preview,
        "blank": show.blank,
    })
}

/// The parts of the show that protocol 1 events follow. Cheap to take before and after each
/// command, unlike a copy of the whole show and its drawing.
#[derive(Clone, Debug, PartialEq)]
pub struct EventState {
    has_ink: bool,
    hidden: bool,
    pen: usize,
    custom: crate::Rgba,
    size: f32,
    program: String,
}

impl EventState {
    pub fn of(s: &Show) -> Self {
        EventState {
            has_ink: !s.ink.strokes.is_empty(),
            hidden: s.ink.hidden,
            pen: s.pen,
            custom: s.custom_color,
            size: s.size,
            program: s.program.clone(),
        }
    }
}

/// The events protocol 1 sends when the show changes from `before` to `after`.
pub fn events(before: &EventState, after: &EventState) -> Vec<(&'static str, Value)> {
    let mut out = Vec::new();
    if before.has_ink && !after.has_ink {
        out.push(("ink.cleared", Value::Null));
    }
    if before.hidden != after.hidden {
        out.push((if after.hidden { "ink.hidden" } else { "ink.shown" }, Value::Null));
    }
    if (before.pen, before.custom, before.size) != (after.pen, after.custom, after.size) {
        out.push(("pen.changed", json!({ "index": after.pen, "name": PENS[after.pen].name })));
    }
    // new in 2.0
    if before.program != after.program {
        out.push(("scene.onAir", json!({ "id": after.program })));
    }
    out
}

/// Who this computer is, for `hello`, `/info` and the status.
#[derive(Clone, Debug, Default)]
pub struct AppInfo {
    pub app: String,
    pub name: String,
    pub version: String,
    pub platform: String,
    pub computer: String,
}

/// The whole protocol 1 status. `clients` is the list of paired controllers.
pub fn status(show: &Show, info: &AppInfo, clients: Value) -> Value {
    json!({
        "protocol": PROTOCOL,
        "app": { "name": info.name, "version": info.version, "platform": info.platform, "computer": info.computer },
        "canvas": canvas_status(show),
        // Outputs and Beam come to the engine later; until then they read as not available.
        "output": { "target": "", "label": "", "wanted": "", "note": "", "error": "", "ndiSize": "1080", "displays": [], "available": { "ndi": false, "syphon": false } },
        "beam": { "available": false, "reason": "Canopy can't control Beam in 2.0 yet", "open": false },
        "clients": clients,
    })
}
