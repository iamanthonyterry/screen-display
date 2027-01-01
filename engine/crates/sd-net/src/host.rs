//! The protocol 1 commands the show can't run by itself: outputs, the web remote and Beam belong
//! to the app around the engine. The app reports how they stand, and takes requests from here.

use serde_json::{Value, json};

/// The request to hand the app, or none when things are already that way.
pub type Outcome = Result<Option<Value>, String>;

const BEAM_COLORS: [&str; 4] = ["white", "warm", "red", "blue"];

/// `None` when the command is the show's own, or one 2.0 can't do yet.
pub fn run(report: &Value, m: &Value) -> Option<Outcome> {
    let c = m["c"].as_str()?;
    Some(match c {
        "canvas.output" => output(report, m),
        "remote.set" => match m["on"].as_bool() {
            Some(on) => Ok((report["remote"]["on"] != on).then(|| json!({ "c": c, "on": on }))),
            None => Err("Give on: true or false".into()),
        },
        "beam.open" | "beam.close" => Ok((report["beam"]["open"] != (c == "beam.open")).then(|| json!({ "c": c }))),
        "beam.mode" | "beam.color" | "beam.start" | "beam.stop" | "beam.flash" => beam(report, m, c),
        _ => return None,
    })
}

fn output(report: &Value, m: &Value) -> Outcome {
    let target = match m["target"].as_str() {
        None if !m["target"].is_null() => return Err("Unknown output".into()),
        None | Some("") => "window",
        Some(t) => t,
    };
    let now = &report["output"];
    match target {
        "window" => {}
        "ndi" | "syphon" if now["available"][target] != true => return Err(format!("{target} is not available")),
        "ndi" | "syphon" => {}
        id if !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit()) => {
            if !now["displays"].as_array().is_some_and(|d| d.iter().any(|d| d["id"] == id)) {
                return Err("Display not found".into());
            }
        }
        _ => return Err("Unknown output".into()),
    }
    Ok((now["target"] != target).then(|| json!({ "c": "canvas.output", "target": target })))
}

/// A whole number from `lo` to `hi`, as a number or in a string, or `default` when left out.
fn int(v: &Value, lo: u64, hi: u64, default: u64) -> Option<u64> {
    let n = match v {
        Value::Null => return Some(default),
        Value::String(s) if s.is_empty() => return Some(default),
        Value::String(s) => s.trim().parse().ok()?,
        v => v.as_u64()?,
    };
    (lo..=hi).contains(&n).then_some(n)
}

fn beam(report: &Value, m: &Value, c: &str) -> Outcome {
    let now = &report["beam"];
    if now["open"] != true {
        return Err("Open Beam first".into());
    }
    match c {
        "beam.mode" => match m["mode"].as_str() {
            Some("show") => Ok(None),
            Some("teams" | "quiz") => Err("Canopy can't start teams or a quiz yet; run the quiz from Screen Display".into()),
            _ => Err("Mode is show, teams or quiz".into()),
        },
        "beam.color" => match m["color"].as_str().filter(|n| BEAM_COLORS.contains(n)) {
            Some(color) => Ok((now["color"] != color).then(|| json!({ "c": c, "color": color }))),
            None => Err("Color is white, warm, red or blue".into()),
        },
        "beam.start" => {
            let bpm = int(&m["bpm"], 40, 240, 120).ok_or("BPM is 40 to 240")?;
            let beats = int(&m["beats"], 1, 500, 64).ok_or("Beats is 1 to 500")?;
            let flashes = int(&m["flashes"], 1, 4, 1).ok_or("Flashes is 1 to 4")?;
            Ok(Some(json!({ "c": c, "bpm": bpm, "beats": beats, "flashes": flashes })))
        }
        "beam.flash" => {
            let ms = int(&m["ms"], 30, 2500, 120).ok_or("Flash length is 30 to 2500 ms")?;
            Ok(Some(json!({ "c": c, "ms": ms })))
        }
        _ => Ok(Some(json!({ "c": c }))),
    }
}

/// What to tell a controller when the app tried and things did not change.
pub fn why(report: &Value, m: &Value) -> String {
    let c = m["c"].as_str().unwrap_or("");
    let said = match c.split('.').next() {
        Some("beam") => &report["beam"]["reason"],
        Some("remote") => &report["remote"]["error"],
        _ => &report["output"]["error"],
    };
    said.as_str().filter(|s| !s.is_empty()).map_or_else(|| format!("Screen Display could not do {c}"), String::from)
}

/// The events 1.x sends when the app's side of the status goes from `a` to `b`.
pub fn events(a: &Value, b: &Value) -> Vec<(&'static str, Value)> {
    let mut out = Vec::new();
    let (po, no) = (&a["output"], &b["output"]);
    let text = |v: &Value| v.as_str().unwrap_or("").to_string();
    let lost = |o: &Value| !text(&o["wanted"]).is_empty() && o["target"] != o["wanted"];
    if po["target"] != no["target"] {
        out.push(("output.changed", json!({ "from": text(&po["target"]), "to": text(&no["target"]) })));
    }
    if !lost(po) && lost(no) {
        out.push(("output.lost", json!({ "wanted": no["wanted"], "error": text(&no["error"]) })));
    }
    if lost(po) && !lost(no) && !text(&no["wanted"]).is_empty() {
        out.push(("output.back", json!({ "target": no["target"] })));
    }
    let (pb, nb) = (&a["beam"], &b["beam"]);
    match (pb["open"] == true, nb["open"] == true) {
        (false, true) => out.push(("beam.opened", Value::Null)),
        (true, false) => out.push(("beam.closed", Value::Null)),
        (true, true) if pb["phones"] != nb["phones"] => out.push(("beam.phonesChanged", json!({ "phones": nb["phones"] }))),
        _ => {}
    }
    let viewers = |v: &Value| v["remote"]["viewers"].as_u64().unwrap_or(0);
    let (was, is) = (viewers(a), viewers(b));
    if was != is {
        out.push((if is > was { "remote.viewerJoined" } else { "remote.viewerLeft" }, json!({ "viewers": is })));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(open: bool, target: &str, wanted: &str) -> Value {
        json!({
            "output": { "target": target, "wanted": wanted, "displays": [{ "id": "2" }], "available": { "ndi": true, "syphon": false } },
            "beam": { "open": open, "color": "white", "phones": 0 },
            "remote": { "on": false, "viewers": 0 },
        })
    }

    #[test]
    fn checks_commands_against_how_things_stand() {
        let r = report(false, "window", "");
        let ask = |m: Value| run(&r, &m);
        assert_eq!(ask(json!({ "c": "canvas.output", "target": "" })), Some(Ok(None)));
        assert!(matches!(ask(json!({ "c": "canvas.output", "target": "2" })), Some(Ok(Some(_)))));
        for bad in ["9", "syphon", "../x"] {
            assert!(matches!(ask(json!({ "c": "canvas.output", "target": bad })), Some(Err(_))), "{bad}");
        }
        assert!(matches!(ask(json!({ "c": "beam.start" })), Some(Err(_))));
        assert_eq!(ask(json!({ "c": "beam.close" })), Some(Ok(None)));
        let on = report(true, "window", "");
        let start = run(&on, &json!({ "c": "beam.start", "bpm": "100" })).unwrap().unwrap().unwrap();
        assert_eq!((start["bpm"].as_u64(), start["beats"].as_u64()), (Some(100), Some(64)));
        assert!(run(&on, &json!({ "c": "beam.flash", "ms": 5 })).unwrap().is_err());
        assert_eq!(run(&on, &json!({ "c": "beam.color", "color": "white" })), Some(Ok(None)));
        assert_eq!(run(&on, &json!({ "c": "ink.clear" })), None);
        assert_eq!(run(&on, &json!({ "c": "notes.clear" })), None);
    }

    #[test]
    fn names_what_changed() {
        let names = |a: &Value, b: &Value| events(a, b).into_iter().map(|e| e.0).collect::<Vec<_>>();
        let on = report(false, "2", "2");
        let gone = report(true, "window", "2");
        assert_eq!(names(&on, &gone), ["output.changed", "output.lost", "beam.opened"]);
        assert_eq!(names(&gone, &on), ["output.changed", "output.back", "beam.closed"]);
        assert!(names(&on, &on).is_empty());
    }
}
