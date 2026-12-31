//! The show: scenes, what is on air, the shared ink and the pen settings.

use serde::{Deserialize, Serialize};

use crate::layer::{Background, Layer, LayerKind, Rect};
use crate::{FRAME_W, Ink, Rgba};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Scene {
    pub id: String,
    pub name: String,
    /// Bottom to top.
    pub layers: Vec<Layer>,
}

impl Scene {
    pub fn layer(&self, id: &str) -> Option<&Layer> {
        self.layers.iter().find(|l| l.id == id)
    }

    pub fn background_mut(&mut self) -> Option<&mut Background> {
        self.layers.iter_mut().find_map(|l| match &mut l.kind {
            LayerKind::Background(b) => Some(b),
            _ => None,
        })
    }
}

/// Where live video comes from. Layers and backgrounds name a source by its id, so a camera
/// used in several scenes is opened once.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SourceDef {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub kind: SourceKind,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SourceKind {
    /// A camera or capture card, by the name the system gives it.
    Camera { device: String },
    /// An NDI source on the network, by its full NDI name ("COMPUTER (Name)").
    Ndi { source: String },
    /// A video file kept in the settings folder. The app plays it and hands over its frames.
    Video { file: String },
    /// A Beam phone's camera, by the id its page keeps. The app decodes and hands over its frames.
    // shortcut: the id lasts as long as the phone's tab; a phone that closes it is added again.
    Phone { phone: String },
    /// Moving bars and a frame counter, for testing without a camera.
    TestPattern,
}

pub const MAX_SOURCES: usize = 16;

/// The two ways to run a show, switched with one toggle (Thomas, 2026-12-30).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ViewMode {
    /// Edit the next scene on Preview while another is on Program, then cut or fade.
    PreviewProgram,
    /// One canvas. Edit unlocks the layers; Live hides everything that edits.
    #[default]
    LiveEdit,
}

/// What covers every output instead of the scene on air.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Blank {
    #[default]
    Off,
    Black,
    Logo,
    /// Color bars, for lining up a screen.
    Test,
}

/// The drawing area, as 1.x and the Canopy `area.set` command name it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AreaWidth {
    #[default]
    Full,
    Half,
    Third,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AreaSide {
    #[default]
    Left,
    Center,
    Right,
}

/// A fade from one scene to another, moved on by [`Show::tick`].
#[derive(Clone, Debug, PartialEq)]
pub struct Take {
    pub from: String,
    pub to: String,
    pub ms: u32,
    pub elapsed_ms: u32,
}

impl Take {
    /// 0 at the start of the fade, 1 at the end.
    pub fn progress(&self) -> f32 {
        if self.ms == 0 { 1.0 } else { (self.elapsed_ms as f32 / self.ms as f32).clamp(0.0, 1.0) }
    }
}

pub const SHOW_VERSION: u32 = 2;
pub const MAX_SCENES: usize = 64;
pub const MAX_LAYERS: usize = 32;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Show {
    pub version: u32,
    pub scenes: Vec<Scene>,
    #[serde(default)]
    pub sources: Vec<SourceDef>,
    pub program: String,
    pub preview: String,
    pub view: ViewMode,
    /// In Live/Edit view: true while live (editing hidden).
    pub live: bool,
    pub ink: Ink,
    pub pen: usize,
    pub size: f32,
    pub custom_color: Rgba,
    pub area_width: AreaWidth,
    pub area_side: AreaSide,
    #[serde(skip)]
    pub take: Option<Take>,
    /// Never read back: a show that was saved blacked out must not start that way.
    #[serde(default, skip_deserializing)]
    pub blank: Blank,
    /// The logo's picture file in the settings folder, empty until one is chosen.
    #[serde(default)]
    pub logo: String,
    #[serde(default)]
    pub cues: Vec<crate::Cue>,
    /// The id of the cue last played, empty before the first.
    #[serde(default)]
    pub cue: String,
}

impl Default for Show {
    fn default() -> Self {
        Show::new()
    }
}

impl Show {
    /// A first show: one scene with a black background and the writing surface on top.
    pub fn new() -> Self {
        let scene = Scene {
            id: "scene1".into(),
            name: "Canvas".into(),
            layers: vec![
                Layer::new("bg", "Background", LayerKind::Background(Background::Blank { color: Rgba::BLACK }), Rect::FULL),
                Layer::new("ink", "Drawing", LayerKind::Ink, Rect::FULL),
            ],
        };
        Show {
            version: SHOW_VERSION,
            program: scene.id.clone(),
            preview: scene.id.clone(),
            scenes: vec![scene],
            sources: Vec::new(),
            view: ViewMode::LiveEdit,
            live: false,
            ink: Ink::default(),
            pen: 0,
            size: 1.0,
            custom_color: crate::PENS[crate::pens::CUSTOM].color,
            area_width: AreaWidth::Full,
            area_side: AreaSide::Left,
            take: None,
            blank: Blank::Off,
            logo: String::new(),
            cues: Vec::new(),
            cue: String::new(),
        }
    }

    pub fn scene(&self, id: &str) -> Option<&Scene> {
        self.scenes.iter().find(|s| s.id == id)
    }

    pub fn source(&self, id: &str) -> Option<&SourceDef> {
        self.sources.iter().find(|s| s.id == id)
    }

    /// The sources a scene draws, so only those are kept running.
    pub fn sources_in(&self, scene: &str) -> Vec<&str> {
        let Some(sc) = self.scene(scene) else { return Vec::new() };
        sc.layers
            .iter()
            .filter_map(|l| match &l.kind {
                LayerKind::Live { source, .. } | LayerKind::Background(Background::Live { source, .. }) => Some(source.as_str()),
                _ => None,
            })
            .collect()
    }

    pub fn scene_mut(&mut self, id: &str) -> Option<&mut Scene> {
        self.scenes.iter_mut().find(|s| s.id == id)
    }

    /// The scene that layer edits go to when a command names none: Preview in Preview/Program
    /// view, the one canvas in Live/Edit view.
    pub fn edit_target(&self) -> &str {
        match self.view {
            ViewMode::PreviewProgram => &self.preview,
            ViewMode::LiveEdit => &self.program,
        }
    }

    /// Moves a fade on. Call once per output frame.
    pub fn tick(&mut self, dt_ms: u32) {
        if let Some(t) = &mut self.take {
            t.elapsed_ms = t.elapsed_ms.saturating_add(dt_ms);
            if t.elapsed_ms >= t.ms {
                self.take = None;
            }
        }
    }

    /// The drawing area box for the current width and side.
    pub fn area_rect(&self) -> Rect {
        let w = match self.area_width {
            AreaWidth::Full => FRAME_W,
            AreaWidth::Half => FRAME_W / 2.0,
            AreaWidth::Third => FRAME_W / 3.0,
        };
        let x = match self.area_side {
            AreaSide::Left => 0.0,
            AreaSide::Center => (FRAME_W - w) / 2.0,
            AreaSide::Right => FRAME_W - w,
        };
        Rect { x, w, ..Rect::FULL }
    }

    /// Fixes anything a hand-edited or older file got wrong, so the rest of the engine can trust it.
    pub fn repaired(mut self) -> Self {
        self.version = SHOW_VERSION;
        self.scenes.truncate(MAX_SCENES);
        self.sources.truncate(MAX_SOURCES);
        for s in &mut self.scenes {
            s.layers.truncate(MAX_LAYERS);
            for l in &mut s.layers {
                l.rect = l.rect.clamped();
                l.opacity = l.opacity.clamp(0.0, 1.0);
            }
        }
        if self.scenes.is_empty() {
            return Show { ink: self.ink, ..Show::new() };
        }
        let first = self.scenes[0].id.clone();
        if self.scene(&self.program).is_none() {
            self.program = first.clone();
        }
        if self.scene(&self.preview).is_none() {
            self.preview = first;
        }
        if !self.logo.is_empty() && !crate::command::valid_file(&self.logo) {
            self.logo.clear();
        }
        self.cues.truncate(crate::cue::MAX_CUES);
        let mut seen = std::collections::HashSet::new();
        self.cues.retain(|c| seen.insert(c.id.clone()));
        for c in &mut self.cues {
            if c.ms != 0 {
                c.ms = c.ms.clamp(100, 5000);
            }
        }
        if !self.cues.iter().any(|c| c.id == self.cue) {
            self.cue.clear();
        }
        self.pen = self.pen.min(crate::PENS.len() - 1);
        self.size = self.size.clamp(0.5, 3.0);
        self.ink.strokes.truncate(crate::ink::MAX_STROKES);
        self.ink.number_strokes();
        self
    }
}
