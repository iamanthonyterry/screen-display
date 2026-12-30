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
    id: Value,
}

/// Runs one client message against the show and returns the `result` message to send back.
/// Returns `None` for a message that is not a command (the connection handles `ping` and `auth`).
pub fn handle(show: &mut Show, text: &str) -> Option<Value> {
    let raw: Value = serde_json::from_str(text).ok()?;
    let env: CmdEnvelope = serde_json::from_value(raw.clone()).ok()?;
    if env.t != "cmd" {
        return None;
    }
    let id = env.id;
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
    })
}
