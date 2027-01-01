//! Commands: the only way anything changes the show.
//!
//! Names and arguments match Canopy control protocol 1 (screen-display PR 14,
//! `docs/canopy-control.md`) wherever that protocol has the command, so Canopy builds that speak
//! protocol 1 keep working. New commands are added beside them, never in their place.

use serde::Deserialize;
use thiserror::Error;

use crate::cue::{Cue, MAX_CUES};
use crate::ink::{MAX_POINTS, MAX_STROKES};
use crate::layer::{Background, Crop, Fit, Layer, LayerKind, Rect};
use crate::pens::{self, CUSTOM, ERASER, PENS};
use crate::show::{AreaSide, AreaWidth, Blank, MAX_LAYERS, MAX_SCENES, MAX_SOURCES, Scene, Show, SourceDef, SourceKind, Take, ViewMode};
use crate::{Point, Rgba, Stroke};

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "c")]
pub enum Command {
    // ---- protocol 1: Canvas is always open in 2.0's one window ----
    #[serde(rename = "canvas.open")]
    CanvasOpen {},
    #[serde(rename = "canvas.close")]
    CanvasClose {},

    // ---- protocol 1: pens ----
    #[serde(rename = "pen.set")]
    PenSet {
        #[serde(default)]
        pen: Option<usize>,
        #[serde(default)]
        name: Option<String>,
    },
    #[serde(rename = "pen.next")]
    PenNext {},
    #[serde(rename = "pen.prev")]
    PenPrev {},
    #[serde(rename = "pen.eraser")]
    PenEraser {},
    #[serde(rename = "pen.color")]
    PenColor { color: Rgba },
    #[serde(rename = "pen.size")]
    PenSize { size: f32 },

    // ---- protocol 1: the drawing ----
    #[serde(rename = "ink.undo")]
    InkUndo {},
    #[serde(rename = "ink.clear")]
    InkClear {},
    #[serde(rename = "ink.hide")]
    InkHide {},
    #[serde(rename = "ink.show")]
    InkShow {},
    #[serde(rename = "ink.toggle")]
    InkToggle {},
    // new: drawing itself, from the native app, the remote or a pen tablet
    #[serde(rename = "ink.begin")]
    InkBegin {
        x: f32,
        y: f32,
        #[serde(default = "full")]
        p: f32,
    },
    #[serde(rename = "ink.points")]
    InkPoints { points: Vec<Point> },
    #[serde(rename = "ink.end")]
    InkEnd {},
    #[serde(rename = "ink.redo")]
    InkRedo {},

    // ---- protocol 1: area and background ----
    #[serde(rename = "area.set")]
    AreaSet {
        #[serde(default)]
        width: Option<AreaWidth>,
        #[serde(default)]
        side: Option<AreaSide>,
    },
    #[serde(rename = "background.set")]
    BackgroundSet {
        #[serde(default)]
        mode: Option<String>,
        #[serde(default)]
        color: Option<Rgba>,
        #[serde(default)]
        fit: Option<Fit>,
        #[serde(default)]
        crop: Option<Crop>,
        /// new: a picture in the settings folder, for `mode: "image"`
        #[serde(default)]
        file: Option<String>,
        /// new: a source id, for `mode: "live"` (or `"camera"` to pick that camera)
        #[serde(default)]
        source: Option<String>,
        #[serde(default)]
        scene: Option<String>,
    },

    // ---- new: cover every output ----
    #[serde(rename = "blank.set")]
    BlankSet { mode: Blank },
    /// An empty name takes the logo away.
    #[serde(rename = "logo.set")]
    LogoSet { file: String },

    // ---- new: live sources ----
    #[serde(rename = "source.add")]
    SourceAdd { source: SourceDef },
    #[serde(rename = "source.remove")]
    SourceRemove { id: String },

    // ---- new: layers ----
    #[serde(rename = "layer.add")]
    LayerAdd {
        layer: Layer,
        #[serde(default)]
        scene: Option<String>,
    },
    #[serde(rename = "layer.update")]
    LayerUpdate {
        id: String,
        #[serde(default)]
        scene: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        rect: Option<Rect>,
        #[serde(default)]
        opacity: Option<f32>,
        #[serde(default)]
        visible: Option<bool>,
        #[serde(default)]
        locked: Option<bool>,
        /// New words, colors and the like; the layer keeps its type.
        #[serde(default)]
        content: Option<LayerKind>,
    },
    #[serde(rename = "timer.set")]
    TimerSet {
        id: String,
        action: TimerAction,
        #[serde(default)]
        scene: Option<String>,
    },
    #[serde(rename = "layer.remove")]
    LayerRemove {
        id: String,
        #[serde(default)]
        scene: Option<String>,
    },
    #[serde(rename = "layer.move")]
    LayerMove {
        id: String,
        index: usize,
        #[serde(default)]
        scene: Option<String>,
    },

    // ---- new: scenes and taking them to air ----
    #[serde(rename = "scene.add")]
    SceneAdd { scene: Scene },
    /// A new scene with a black background and the writing surface, or with a copy of `from`'s layers.
    #[serde(rename = "scene.new")]
    SceneNew {
        id: String,
        name: String,
        #[serde(default)]
        from: Option<String>,
    },
    #[serde(rename = "scene.rename")]
    SceneRename { id: String, name: String },
    #[serde(rename = "scene.remove")]
    SceneRemove { id: String },
    /// Puts a scene straight on air, as Live/Edit view does: a cut, or a fade over `ms`.
    #[serde(rename = "scene.go")]
    SceneGo {
        id: String,
        #[serde(default)]
        ms: u32,
    },
    #[serde(rename = "scene.preview")]
    ScenePreview { id: String },
    #[serde(rename = "take.cut")]
    TakeCut {},
    #[serde(rename = "take.fade")]
    TakeFade {
        #[serde(default = "fade_ms")]
        ms: u32,
    },

    // ---- new: the cue list ----
    /// A cue for `scene`, or for the scene on screen, at the end of the list.
    #[serde(rename = "cue.add")]
    CueAdd {
        id: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        scene: Option<String>,
        #[serde(default)]
        ms: u32,
    },
    #[serde(rename = "cue.update")]
    CueUpdate {
        id: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        ms: Option<u32>,
    },
    /// Moves a cue up (`by` below 0) or down one place.
    #[serde(rename = "cue.move")]
    CueMove { id: String, by: i32 },
    #[serde(rename = "cue.remove")]
    CueRemove { id: String },
    #[serde(rename = "cue.jump")]
    CueJump { id: String },
    #[serde(rename = "cue.go")]
    CueGo {},
    #[serde(rename = "cue.back")]
    CueBack {},

    // ---- new: the view toggle ----
    #[serde(rename = "view.set")]
    ViewSet { mode: ViewMode },
    #[serde(rename = "live.set")]
    LiveSet { on: bool },
}

fn full() -> f32 {
    1.0
}
fn fade_ms() -> u32 {
    500
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimerAction {
    Start,
    Pause,
    Reset,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// What a command did. `Already` is protocol 1's `already: true`: nothing needed to change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Applied {
    Changed,
    Already,
}

#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum CommandError {
    #[error("{0}")]
    BadArgs(String),
    #[error("{0} is not available yet")]
    Unsupported(String),
    #[error("no {0} with that id")]
    NotFound(&'static str),
    #[error("that layer is locked")]
    Locked,
    #[error("too many {0}")]
    TooMany(&'static str),
}

use Applied::{Already, Changed};

fn bad(msg: &str) -> CommandError {
    CommandError::BadArgs(msg.to_string())
}

fn changed_if(changed: bool) -> Applied {
    if changed { Changed } else { Already }
}

/// Points far outside the frame are a sign of a broken sender; reject them.
fn in_reach(x: f32, y: f32) -> bool {
    x.is_finite() && y.is_finite() && (-4000.0..=6000.0).contains(&x) && (-4000.0..=5000.0).contains(&y)
}

impl Show {
    pub fn apply(&mut self, cmd: Command) -> Result<Applied, CommandError> {
        use Command::*;
        match cmd {
            CanvasOpen {} | CanvasClose {} => Ok(Already),

            PenSet { pen, name } => {
                let i = match (pen, name) {
                    (Some(i), _) if i < PENS.len() => i,
                    (Some(_), _) => return Err(bad("pen is out of range")),
                    (None, Some(n)) => pens::by_name(&n).ok_or_else(|| bad("no pen with that name"))?,
                    (None, None) => return Err(bad("give pen or name")),
                };
                Ok(self.set_pen(i))
            }
            PenNext {} => Ok(self.set_pen((self.pen + 1) % PENS.len())),
            PenPrev {} => Ok(self.set_pen((self.pen + PENS.len() - 1) % PENS.len())),
            PenEraser {} => Ok(self.set_pen(ERASER)),
            PenColor { color } => {
                let changed = self.custom_color != color || self.pen != CUSTOM;
                self.custom_color = color;
                self.pen = CUSTOM;
                Ok(changed_if(changed))
            }
            PenSize { size } => {
                if !(0.5..=3.0).contains(&size) {
                    return Err(bad("size must be 0.5 to 3"));
                }
                let changed = self.size != size;
                self.size = size;
                Ok(changed_if(changed))
            }

            InkUndo {} => match self.ink.strokes.pop() {
                Some(s) => {
                    self.ink.undone.push(s);
                    Ok(Changed)
                }
                None => Ok(Already),
            },
            InkRedo {} => match self.ink.undone.pop() {
                Some(s) => {
                    self.ink.strokes.push(s);
                    Ok(Changed)
                }
                None => Ok(Already),
            },
            InkClear {} => {
                let changed = !self.ink.strokes.is_empty() || self.ink.live.is_some() || !self.ink.remote.is_empty();
                self.ink.remote.clear();
                self.ink.strokes.clear();
                self.ink.live = None;
                self.ink.undone.clear();
                Ok(changed_if(changed))
            }
            InkHide {} => Ok(self.set_hidden(true)),
            InkShow {} => Ok(self.set_hidden(false)),
            InkToggle {} => Ok(self.set_hidden(!self.ink.hidden)),
            InkBegin { x, y, p } => {
                if !in_reach(x, y) {
                    return Err(bad("point is outside the frame"));
                }
                // A begin while drawing ends the earlier stroke, as lifting the pen would have.
                self.end_stroke();
                let mut s = Stroke::with_pen(self.pen, self.size, self.custom_color);
                s.points.push(Point { x, y, p: p.clamp(0.0, 1.0) });
                self.ink.next_id += 1;
                s.id = self.ink.next_id;
                self.ink.live = Some(s);
                // Drawing on a hidden surface shows it again, as 1.x does.
                self.set_hidden(false);
                Ok(Changed)
            }
            InkPoints { points } => {
                let Some(live) = &mut self.ink.live else { return Ok(Already) };
                if points.iter().any(|p| !in_reach(p.x, p.y)) {
                    return Err(bad("point is outside the frame"));
                }
                let room = MAX_POINTS.saturating_sub(live.points.len());
                live.points.extend(points.into_iter().take(room).map(|p| Point { p: p.p.clamp(0.0, 1.0), ..p }));
                Ok(Changed)
            }
            InkEnd {} => Ok(changed_if(self.end_stroke())),

            AreaSet { width, side } => {
                let before = (self.area_width, self.area_side);
                if let Some(w) = width {
                    self.area_width = w;
                }
                if let Some(s) = side {
                    self.area_side = s;
                }
                let rect = self.area_rect();
                for scene in &mut self.scenes {
                    for l in scene.layers.iter_mut().filter(|l| l.is_ink()) {
                        l.rect = rect;
                    }
                }
                Ok(changed_if(before != (self.area_width, self.area_side)))
            }
            BackgroundSet { mode, color, fit, crop, file, source, scene } => {
                // A camera background needs a camera source: the one named, or the first one.
                let live_source = match mode.as_deref() {
                    Some("camera") => Some(
                        self.sources
                            .iter()
                            .find(|s| matches!(s.kind, SourceKind::Camera { .. }) && source.as_ref().is_none_or(|id| *id == s.id))
                            .map(|s| s.id.clone())
                            .ok_or_else(|| bad("add a camera source first"))?,
                    ),
                    Some("live") => {
                        let id = source.clone().ok_or_else(|| bad("give source for a live background"))?;
                        self.source(&id).ok_or(CommandError::NotFound("source"))?;
                        Some(id)
                    }
                    _ => None,
                };
                let target = scene.unwrap_or_else(|| self.edit_target().to_string());
                let scene = self.scene_mut(&target).ok_or(CommandError::NotFound("scene"))?;
                let bg = scene.background_mut().ok_or(CommandError::NotFound("background layer"))?;
                let next = match mode.as_deref() {
                    Some("camera") | Some("live") => Background::Live {
                        source: live_source.expect("checked above"),
                        fit: fit.unwrap_or_default(),
                        crop: crop.unwrap_or_default(),
                    },
                    Some("blank") => Background::Blank { color: color.unwrap_or(Rgba::BLACK) },
                    Some("image") => {
                        let file = file.ok_or_else(|| bad("give file for an image background"))?;
                        if !valid_file(&file) {
                            return Err(bad("file must be a picture name in the settings folder"));
                        }
                        Background::Image { file, fit: fit.unwrap_or_default(), crop: crop.unwrap_or_default() }
                    }
                    Some(_) => return Err(bad("mode must be blank, image, camera or live")),
                    None => match bg.clone() {
                        Background::Blank { color: c } => Background::Blank { color: color.unwrap_or(c) },
                        Background::Image { file, fit: f, crop: cr } => {
                            Background::Image { file, fit: fit.unwrap_or(f), crop: crop.unwrap_or(cr) }
                        }
                        Background::Live { source: id, fit: f, crop: cr } => {
                            Background::Live { source: id, fit: fit.unwrap_or(f), crop: crop.unwrap_or(cr) }
                        }
                    },
                };
                let changed = *bg != next;
                *bg = next;
                Ok(changed_if(changed))
            }

            BlankSet { mode } => {
                if mode == Blank::Logo && self.logo.is_empty() {
                    return Err(bad("choose a logo first"));
                }
                let changed = self.blank != mode;
                self.blank = mode;
                Ok(changed_if(changed))
            }
            LogoSet { file } => {
                if !file.is_empty() && !valid_file(&file) {
                    return Err(bad("file must be a picture name in the settings folder"));
                }
                let changed = self.logo != file;
                if file.is_empty() && self.blank == Blank::Logo {
                    self.blank = Blank::Black;
                }
                self.logo = file;
                Ok(changed_if(changed))
            }

            SourceAdd { source } => {
                if !valid_id(&source.id) {
                    return Err(bad("source id must be 1 to 16 letters or digits"));
                }
                if self.source(&source.id).is_some() {
                    return Err(bad("a source with that id is already in the show"));
                }
                if self.sources.len() >= MAX_SOURCES {
                    return Err(CommandError::TooMany("sources"));
                }
                let name_ok = |n: &str| (1..=200).contains(&n.len());
                match &source.kind {
                    SourceKind::Camera { device } if !name_ok(device) => return Err(bad("give the camera's name")),
                    SourceKind::Ndi { source: n } if !name_ok(n) => return Err(bad("give the NDI source's name")),
                    SourceKind::Phone { phone } if !name_ok(phone) => return Err(bad("give the phone's id")),
                    SourceKind::Video { file } if !plain_name(file, &["mp4", "mov", "m4v"]) => {
                        return Err(bad("file must be a video name in the settings folder"));
                    }
                    _ => {}
                }
                let mut source = source;
                source.name = source.name.chars().take(60).collect();
                self.sources.push(source);
                Ok(Changed)
            }
            SourceRemove { id } => {
                let i = self.sources.iter().position(|s| s.id == id).ok_or(CommandError::NotFound("source"))?;
                // Layers that used it stay, showing nothing, so the operator sees what is missing.
                self.sources.remove(i);
                Ok(Changed)
            }

            LayerAdd { layer, scene } => {
                self.check_layer(&layer)?;
                let target = scene.unwrap_or_else(|| self.edit_target().to_string());
                let scene = self.scene_mut(&target).ok_or(CommandError::NotFound("scene"))?;
                if scene.layers.len() >= MAX_LAYERS {
                    return Err(CommandError::TooMany("layers"));
                }
                if scene.layer(&layer.id).is_some() {
                    return Err(bad("a layer with that id is already in the scene"));
                }
                let mut layer = layer;
                layer.rect = layer.rect.clamped();
                layer.opacity = layer.opacity.clamp(0.0, 1.0);
                scene.layers.push(layer);
                Ok(Changed)
            }
            LayerUpdate { id, scene, name, rect, opacity, visible, locked, content } => {
                if let Some(kind) = &content {
                    self.check_kind(kind)?;
                }
                let target = scene.unwrap_or_else(|| self.edit_target().to_string());
                let scene = self.scene_mut(&target).ok_or(CommandError::NotFound("scene"))?;
                let l = scene.layers.iter_mut().find(|l| l.id == id).ok_or(CommandError::NotFound("layer"))?;
                // A locked layer can still be unlocked, shown and hidden; it can't be moved or renamed.
                if l.locked && locked != Some(false) && (rect.is_some() || name.is_some() || opacity.is_some() || content.is_some()) {
                    return Err(CommandError::Locked);
                }
                // Checked before anything changes, so a refused update leaves the layer as it was.
                if let Some(v) = &content {
                    // The background and the drawing have commands of their own.
                    let fixed = matches!(l.kind, LayerKind::Ink | LayerKind::Background(_));
                    if fixed || std::mem::discriminant(v) != std::mem::discriminant(&l.kind) {
                        return Err(bad("content must be the layer's own type"));
                    }
                }
                let before = l.clone();
                if let Some(v) = locked {
                    l.locked = v;
                }
                if let Some(v) = name {
                    l.name = v.chars().take(60).collect();
                }
                if let Some(v) = rect {
                    l.rect = v.clamped();
                }
                if let Some(v) = opacity {
                    l.opacity = v.clamp(0.0, 1.0);
                }
                if let Some(v) = visible {
                    l.visible = v;
                }
                if let Some(v) = content {
                    l.kind = v;
                }
                Ok(changed_if(*l != before))
            }
            TimerSet { id, action, scene } => {
                let target = scene.unwrap_or_else(|| self.edit_target().to_string());
                let scene = self.scene_mut(&target).ok_or(CommandError::NotFound("scene"))?;
                let l = scene.layers.iter_mut().find(|l| l.id == id).ok_or(CommandError::NotFound("layer"))?;
                let LayerKind::Timer { since, held, .. } = &mut l.kind else { return Err(bad("that layer isn't a timer")) };
                let before = (*since, *held);
                match action {
                    TimerAction::Start => _ = since.get_or_insert_with(now_ms),
                    TimerAction::Pause => {
                        if let Some(s) = since.take() {
                            *held = held.saturating_add(now_ms().saturating_sub(s));
                        }
                    }
                    TimerAction::Reset => (*since, *held) = (None, 0),
                }
                Ok(changed_if(before != (*since, *held)))
            }
            LayerRemove { id, scene } => {
                let target = scene.unwrap_or_else(|| self.edit_target().to_string());
                let scene = self.scene_mut(&target).ok_or(CommandError::NotFound("scene"))?;
                let i = scene.layers.iter().position(|l| l.id == id).ok_or(CommandError::NotFound("layer"))?;
                if scene.layers[i].locked {
                    return Err(CommandError::Locked);
                }
                scene.layers.remove(i);
                Ok(Changed)
            }
            LayerMove { id, index, scene } => {
                let target = scene.unwrap_or_else(|| self.edit_target().to_string());
                let scene = self.scene_mut(&target).ok_or(CommandError::NotFound("scene"))?;
                let i = scene.layers.iter().position(|l| l.id == id).ok_or(CommandError::NotFound("layer"))?;
                let to = index.min(scene.layers.len() - 1);
                if i == to {
                    return Ok(Already);
                }
                let l = scene.layers.remove(i);
                scene.layers.insert(to, l);
                Ok(Changed)
            }

            SceneAdd { scene } => {
                if !valid_id(&scene.id) {
                    return Err(bad("scene id must be 1 to 16 letters or digits"));
                }
                if self.scenes.len() >= MAX_SCENES {
                    return Err(CommandError::TooMany("scenes"));
                }
                if self.scene(&scene.id).is_some() {
                    return Err(bad("a scene with that id is already in the show"));
                }
                if scene.layers.len() > MAX_LAYERS {
                    return Err(CommandError::TooMany("layers"));
                }
                let mut scene = scene;
                for (i, layer) in scene.layers.iter().enumerate() {
                    self.check_layer(layer)?;
                    if scene.layers[..i].iter().any(|l| l.id == layer.id) {
                        return Err(bad("layer ids must differ"));
                    }
                }
                for layer in &mut scene.layers {
                    layer.rect = layer.rect.clamped();
                    layer.opacity = layer.opacity.clamp(0.0, 1.0);
                }
                self.scenes.push(scene);
                Ok(Changed)
            }
            SceneNew { id, name, from } => {
                if !valid_id(&id) {
                    return Err(bad("scene id must be 1 to 16 letters or digits"));
                }
                if self.scenes.len() >= MAX_SCENES {
                    return Err(CommandError::TooMany("scenes"));
                }
                if self.scene(&id).is_some() {
                    return Err(bad("a scene with that id is already in the show"));
                }
                let layers = match from {
                    Some(from) => self.scene(&from).ok_or(CommandError::NotFound("scene"))?.layers.clone(),
                    None => {
                        let mut layers = Show::new().scenes.remove(0).layers;
                        for l in layers.iter_mut().filter(|l| l.is_ink()) {
                            l.rect = self.area_rect();
                        }
                        layers
                    }
                };
                self.scenes.push(Scene { id, name: name.chars().take(60).collect(), layers });
                Ok(Changed)
            }
            SceneRename { id, name } => {
                let scene = self.scene_mut(&id).ok_or(CommandError::NotFound("scene"))?;
                let name: String = name.chars().take(60).collect();
                let changed = scene.name != name;
                scene.name = name;
                Ok(changed_if(changed))
            }
            SceneRemove { id } => {
                if self.scene(&id).is_none() {
                    return Err(CommandError::NotFound("scene"));
                }
                if self.program == id || self.preview == id || self.take.as_ref().is_some_and(|t| t.from == id) {
                    return Err(bad("a scene that is on screen can't be removed"));
                }
                self.scenes.retain(|s| s.id != id);
                Ok(Changed)
            }
            SceneGo { id, ms } => {
                if self.scene(&id).is_none() {
                    return Err(CommandError::NotFound("scene"));
                }
                check_fade(ms)?;
                if self.program == id {
                    return Ok(Already);
                }
                let from = std::mem::replace(&mut self.program, id.clone());
                self.preview = id;
                self.take = (ms > 0).then(|| Take { from, to: self.program.clone(), ms, elapsed_ms: 0 });
                Ok(Changed)
            }
            ScenePreview { id } => {
                if self.scene(&id).is_none() {
                    return Err(CommandError::NotFound("scene"));
                }
                let changed = self.preview != id;
                self.preview = id;
                Ok(changed_if(changed))
            }
            TakeCut {} => Ok(self.take(0)),
            TakeFade { ms } => {
                if !(100..=5000).contains(&ms) {
                    return Err(bad("ms must be 100 to 5000"));
                }
                Ok(self.take(ms))
            }

            CueAdd { id, name, scene, ms } => {
                if !valid_id(&id) || self.cues.iter().any(|c| c.id == id) {
                    return Err(bad("cue id must be new, 1 to 16 letters or digits"));
                }
                if self.cues.len() >= MAX_CUES {
                    return Err(CommandError::TooMany("cues"));
                }
                check_fade(ms)?;
                let scene = scene.unwrap_or_else(|| self.program.clone());
                let found = self.scene(&scene).ok_or(CommandError::NotFound("scene"))?;
                let name = name.unwrap_or_else(|| found.name.clone()).chars().take(60).collect();
                self.cues.push(Cue { id, name, scene, ms });
                Ok(Changed)
            }
            CueUpdate { id, name, ms } => {
                if let Some(ms) = ms {
                    check_fade(ms)?;
                }
                let cue = self.cues.iter_mut().find(|c| c.id == id).ok_or(CommandError::NotFound("cue"))?;
                let before = cue.clone();
                if let Some(name) = name {
                    cue.name = name.chars().take(60).collect();
                }
                cue.ms = ms.unwrap_or(cue.ms);
                Ok(changed_if(*cue != before))
            }
            CueMove { id, by } => {
                let i = self.cues.iter().position(|c| c.id == id).ok_or(CommandError::NotFound("cue"))?;
                let j = if by < 0 { i.checked_sub(1) } else { (by > 0 && i + 1 < self.cues.len()).then_some(i + 1) };
                if let Some(j) = j {
                    self.cues.swap(i, j);
                }
                Ok(changed_if(j.is_some()))
            }
            CueRemove { id } => {
                let i = self.cues.iter().position(|c| c.id == id).ok_or(CommandError::NotFound("cue"))?;
                self.cues.remove(i);
                if self.cue == id {
                    // Go then carries on with the cue that followed it.
                    self.cue = i.checked_sub(1).map(|p| self.cues[p].id.clone()).unwrap_or_default();
                }
                Ok(Changed)
            }
            CueJump { id } => {
                let cue = self.cues.iter().find(|c| c.id == id).ok_or(CommandError::NotFound("cue"))?;
                if self.scene(&cue.scene).is_none() {
                    return Err(CommandError::NotFound("scene"));
                }
                Ok(self.play_cue(&id))
            }
            CueGo {} => Ok(self.cue_go()),
            CueBack {} => Ok(self.cue_back()),

            ViewSet { mode } => {
                let changed = self.view != mode;
                self.view = mode;
                // Live/Edit has one canvas: Preview follows Program.
                if mode == ViewMode::LiveEdit {
                    self.preview = self.program.clone();
                }
                Ok(changed_if(changed))
            }
            LiveSet { on } => {
                let changed = self.live != on;
                self.live = on;
                Ok(changed_if(changed))
            }
        }
    }

    /// For a show file from anywhere: repaired, then refused unless the commands that build a
    /// show would accept its sources and layers, so no file can name a path of its own.
    pub fn checked(self) -> Result<Self, CommandError> {
        let mut show = self.repaired();
        for source in std::mem::take(&mut show.sources) {
            show.apply(Command::SourceAdd { source })?;
        }
        for layer in show.scenes.iter().flat_map(|s| &s.layers) {
            show.check_layer(layer)?;
        }
        Ok(show)
    }

    fn check_layer(&self, layer: &Layer) -> Result<(), CommandError> {
        if !valid_id(&layer.id) {
            return Err(bad("layer id must be 1 to 16 letters or digits"));
        }
        self.check_kind(&layer.kind)
    }

    fn check_kind(&self, kind: &LayerKind) -> Result<(), CommandError> {
        let size_ok = |s: &f32| (8.0..=400.0).contains(s);
        match kind {
            LayerKind::Image { file, .. } | LayerKind::Background(Background::Image { file, .. }) if !valid_file(file) => {
                Err(bad("file must be a picture name in the settings folder"))
            }
            LayerKind::Live { source, .. } | LayerKind::Background(Background::Live { source, .. }) if self.source(source).is_none() => {
                Err(CommandError::NotFound("source"))
            }
            LayerKind::Text { size, .. } | LayerKind::Clock { size, .. } | LayerKind::Timer { size, .. } if !size_ok(size) => {
                Err(bad("size must be 8 to 400"))
            }
            LayerKind::Text { text, .. } if text.len() > crate::layer::MAX_TEXT => Err(bad("that is too much text")),
            LayerKind::Timer { duration, .. } if *duration > 86_400 => Err(bad("a timer can be a day at most")),
            _ => Ok(()),
        }
    }

    fn set_pen(&mut self, i: usize) -> Applied {
        let changed = self.pen != i;
        self.pen = i;
        changed_if(changed)
    }

    fn set_hidden(&mut self, hidden: bool) -> Applied {
        let changed = self.ink.hidden != hidden;
        self.ink.hidden = hidden;
        changed_if(changed)
    }

    /// Starts a web remote's line and returns its id. Drawing shows a hidden surface.
    pub fn remote_begin(&mut self, mut s: Stroke) -> u64 {
        self.ink.next_id += 1;
        s.id = self.ink.next_id;
        s.points.truncate(MAX_POINTS);
        self.ink.remote.push(s);
        self.set_hidden(false);
        self.ink.next_id
    }

    /// Adds to a remote line and returns how many points it has; `None` if it is gone.
    pub fn remote_points(&mut self, id: u64, points: Vec<Point>) -> Option<usize> {
        let s = self.ink.remote.iter_mut().find(|s| s.id == id)?;
        let room = MAX_POINTS.saturating_sub(s.points.len());
        s.points.extend(points.into_iter().take(room));
        Some(s.points.len())
    }

    /// Finishes a remote line.
    pub fn remote_end(&mut self, id: u64) {
        if let Some(i) = self.ink.remote.iter().position(|s| s.id == id) {
            let s = self.ink.remote.remove(i);
            self.add_stroke(s);
        }
    }

    fn add_stroke(&mut self, s: Stroke) {
        self.ink.undone.clear();
        self.ink.commit(s);
        if self.ink.strokes.len() > MAX_STROKES {
            self.ink.strokes.remove(0);
        }
    }

    /// Commits the live stroke. Returns false when nothing was being drawn.
    fn end_stroke(&mut self) -> bool {
        let Some(s) = self.ink.live.take() else { return false };
        self.add_stroke(s);
        true
    }

    /// Puts Preview on Program. In Live/Edit view there is nothing to take.
    fn take(&mut self, ms: u32) -> Applied {
        if self.view == ViewMode::LiveEdit || self.preview == self.program {
            return Already;
        }
        let from = std::mem::replace(&mut self.program, self.preview.clone());
        // Swap, as switchers do, so the old scene is ready on Preview.
        self.preview = from.clone();
        self.take = (ms > 0).then(|| Take { from, to: self.program.clone(), ms, elapsed_ms: 0 });
        Changed
    }
}

/// 0 is a cut.
fn check_fade(ms: u32) -> Result<(), CommandError> {
    if ms != 0 && !(100..=5000).contains(&ms) {
        return Err(bad("ms must be 0, or 100 to 5000"));
    }
    Ok(())
}

fn valid_id(id: &str) -> bool {
    (1..=16).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// A picture kept in the settings folder: a plain name, never a path.
pub(crate) fn valid_file(f: &str) -> bool {
    plain_name(f, &["png", "jpg", "jpeg"])
}

fn plain_name(f: &str, kinds: &[&str]) -> bool {
    let Some((stem, ext)) = f.rsplit_once('.') else { return false };
    (1..=32).contains(&stem.len())
        && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && kinds.contains(&ext.to_ascii_lowercase().as_str())
}

#[cfg(test)]
mod layer_content_tests {
    use crate::{Command, Show};

    fn run(show: &mut Show, json: &str) -> bool {
        show.apply(serde_json::from_str::<Command>(json).unwrap()).is_ok()
    }

    #[test]
    fn scenes_are_made_switched_and_removed() {
        let mut show = Show::default();
        let first = show.program.clone();
        assert!(run(&mut show, r#"{"c":"scene.new","id":"s2","name":"Sermon"}"#));
        assert!(run(&mut show, r#"{"c":"scene.go","id":"s2","ms":500}"#));
        assert_eq!((show.program.as_str(), show.preview.as_str()), ("s2", "s2"));
        // Neither the scene on air nor the one fading out can go.
        assert!(!run(&mut show, r#"{"c":"scene.remove","id":"s2"}"#));
        assert!(!run(&mut show, &format!(r#"{{"c":"scene.remove","id":"{first}"}}"#)));
        show.tick(600);
        assert!(run(&mut show, &format!(r#"{{"c":"scene.remove","id":"{first}"}}"#)));
    }

    #[test]
    fn a_video_source_names_a_video_in_the_folder() {
        let mut show = Show::default();
        let add = |file: &str| format!(r#"{{"c":"source.add","source":{{"id":"v1","name":"v","kind":"video","file":"{file}"}}}}"#);
        assert!(!run(&mut show, &add("../a.mp4")));
        assert!(!run(&mut show, &add("a.png")));
        assert!(run(&mut show, &add("a.MOV")));
    }

    #[test]
    fn words_and_timers_are_checked_on_the_way_in() {
        let mut show = Show::default();
        assert!(run(
            &mut show,
            r#"{"c":"layer.add","layer":{"id":"t1","name":"Timer","type":"timer","rect":{"x":0,"y":0,"w":800,"h":300}}}"#
        ));
        assert!(run(&mut show, r#"{"c":"timer.set","id":"t1","action":"start"}"#));
        assert!(!run(&mut show, r#"{"c":"layer.update","id":"t1","content":{"type":"text","text":"a"}}"#));
        assert!(!run(&mut show, r#"{"c":"layer.update","id":"t1","content":{"type":"timer","size":9000}}"#));
        // A whole scene gets the same checks as one layer: a picture can't name a path.
        let scene = r#"{"c":"scene.add","scene":{"id":"s2","name":"Two","layers":[{"id":"a","name":"a","type":"image","file":"../x.png","rect":{"x":0,"y":0,"w":9,"h":9}}]}}"#;
        assert!(!run(&mut show, scene));
    }
}
