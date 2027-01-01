//! What the native apps can do: start the engine, send it commands, read its state and give it
//! windows to draw into. Nothing else crosses.

use std::sync::Arc;

uniffi::setup_scaffolding!();

#[derive(Debug, thiserror::Error, uniffi::Error)]
#[uniffi(flat_error)]
pub enum EngineError {
    #[error("{0}")]
    Failed(String),
}

#[derive(uniffi::Record)]
pub struct Stats {
    pub frames: u64,
    pub late: u64,
    pub missed_presents: u64,
    pub windows: u32,
    pub ndi_sent: u64,
    pub ndi_dropped: u64,
    pub camera_frames: u64,
    pub error: String,
}

#[derive(uniffi::Record)]
pub struct MidiAction {
    pub id: String,
    pub label: String,
    pub note: Option<u8>,
}

#[derive(uniffi::Record)]
pub struct MidiStatus {
    pub inputs: Vec<String>,
    pub input: String,
    pub last_note: Option<u8>,
    pub learning: String,
    pub actions: Vec<MidiAction>,
    pub heard: u64,
    pub error: String,
}

#[derive(uniffi::Record)]
pub struct BeamPhone {
    pub id: String,
    pub number: u32,
    pub name: String,
    pub online: bool,
    pub no_video: bool,
    /// Its camera is coming in now.
    pub video: bool,
    pub light: bool,
}

/// One H.264 picture from a phone, in Annex B form, for the source it belongs to.
#[derive(uniffi::Record)]
pub struct PhoneSample {
    pub phone: String,
    pub source: String,
    pub keyframe: bool,
    pub data: Vec<u8>,
}

#[derive(uniffi::Record)]
pub struct BeamLook {
    pub color: String,
    pub pattern: String,
    pub screen_only: bool,
}

#[derive(uniffi::Record)]
pub struct BeamStatus {
    pub on: bool,
    pub url: String,
    pub error: String,
    pub domain: String,
    pub expires: String,
    pub address: String,
    pub phones: Vec<BeamPhone>,
    pub look: BeamLook,
}

#[derive(uniffi::Record)]
pub struct RemoteStatus {
    pub on: bool,
    pub urls: Vec<String>,
    pub viewers: u32,
    pub pin: String,
    pub error: String,
}

#[derive(uniffi::Record, PartialEq)]
pub struct ControlStatus {
    pub on: bool,
    pub key: String,
    pub port: u16,
    pub clients: Vec<String>,
    pub error: String,
}

#[derive(uniffi::Record)]
pub struct Notice {
    pub count: u64,
    pub text: String,
}

#[derive(uniffi::Record)]
pub struct Options {
    pub notify: bool,
    pub port: u16,
    pub notes_side: String,
    pub web_pens: Vec<u32>,
    pub web_tools: Vec<String>,
    pub ndi_name: String,
    pub ndi_clean: bool,
}

#[derive(uniffi::Object)]
pub struct Engine(sd_engine::Engine);

#[uniffi::export]
impl Engine {
    #[uniffi::constructor]
    pub fn new(data_dir: String) -> Result<Arc<Self>, EngineError> {
        sd_engine::Engine::start(data_dir.into()).map(|e| Arc::new(Engine(e))).map_err(EngineError::Failed)
    }

    pub fn command(&self, json: String) -> Result<(), EngineError> {
        self.0.command(&json).map_err(EngineError::Failed)
    }

    pub fn quiz_questions(&self) -> Result<String, EngineError> {
        self.0.quiz_questions().map_err(EngineError::Failed)
    }

    pub fn quiz_save(&self, json: String) -> Result<(), EngineError> {
        self.0.quiz_save(&json).map_err(EngineError::Failed)
    }

    /// "start", "next" or "end".
    pub fn quiz_do(&self, action: String, teams: u32) -> Result<(), EngineError> {
        self.0.quiz_do(&action, teams).map_err(EngineError::Failed)
    }

    pub fn quiz_view(&self) -> String {
        self.0.quiz_view()
    }

    /// Writes the show, without the drawing, to a file the operator chose.
    pub fn save_show_as(&self, path: String) -> Result<(), EngineError> {
        self.0.save_show_as(&path).map_err(EngineError::Failed)
    }

    /// Puts a saved show in place of the one on screen.
    pub fn open_show(&self, path: String) -> Result<(), EngineError> {
        self.0.open_show(&path).map_err(EngineError::Failed)
    }

    /// The whole show as JSON, in the shape `show.json` is saved in.
    pub fn show_json(&self) -> String {
        serde_json::to_string(&self.0.show()).unwrap_or_default()
    }

    pub fn stats(&self) -> Stats {
        let s = self.0.stats();
        Stats {
            frames: s.frames,
            late: s.late,
            missed_presents: s.missed_presents,
            windows: s.windows,
            ndi_sent: s.ndi_sent,
            ndi_dropped: s.ndi_dropped,
            camera_frames: s.camera_frames,
            error: s.error,
        }
    }

    /// `layer` is the address of a `CAMetalLayer`, which must stay alive until `detach` returns.
    pub fn attach(&self, id: u32, layer: u64, width: u32, height: u32) {
        // Safety: the app keeps the layer until `detach` returns, as said above.
        unsafe { self.0.attach(id, layer as usize, width, height) }
    }

    pub fn resize(&self, id: u32, width: u32, height: u32) {
        self.0.resize(id, width, height)
    }

    pub fn detach(&self, id: u32) {
        self.0.detach(id)
    }

    /// A frame of a video the app is playing: rows of blue, green, red, alpha.
    pub fn video_frame(&self, source: String, width: u32, height: u32, stride: u32, data: Vec<u8>) {
        if let Some(frame) = sd_core::VideoFrame::new(width, height, sd_core::PixelLayout::Bgra, stride, data) {
            self.0.video_frame(&source, frame);
        }
    }

    /// Window `id` shows this scene a few times a second: a multiview tile.
    pub fn watch(&self, id: u32, scene: String) {
        self.0.watch(id, &scene)
    }

    /// The NDI sources on the network. Takes two seconds, so call it off the main thread.
    pub fn ndi_sources(&self) -> Vec<String> {
        sd_engine::ndi_sources()
    }

    pub fn set_syphon(&self, on: bool) {
        self.0.set_syphon(on)
    }

    pub fn set_ndi(&self, on: bool) {
        self.0.set_ndi(on)
    }

    pub fn midi_status(&self) -> MidiStatus {
        let s = self.0.midi_status();
        let actions =
            sd_engine::midi::actions().into_iter().zip(s.notes).map(|(a, note)| MidiAction { id: a.id, label: a.label, note }).collect();
        MidiStatus {
            inputs: s.inputs,
            input: s.input,
            last_note: s.last_note,
            learning: s.learning,
            actions,
            heard: s.heard,
            error: s.error,
        }
    }

    pub fn midi_learn(&self, action: String) {
        self.0.midi_learn(&action)
    }

    pub fn midi_unbind(&self, action: String) {
        self.0.midi_unbind(&action)
    }

    pub fn midi_select(&self, input: String) {
        self.0.midi_select(&input)
    }

    pub fn notice(&self) -> Notice {
        let (count, text) = self.0.notice();
        Notice { count, text }
    }

    pub fn options(&self) -> Options {
        let o = self.0.options();
        let web_pens = o.web_pens.into_iter().map(|p| p as u32).collect();
        Options {
            notify: o.notify,
            port: o.port,
            notes_side: o.notes_side,
            web_pens,
            web_tools: o.web_tools,
            ndi_name: o.ndi_name,
            ndi_clean: o.ndi_clean,
        }
    }

    pub fn set_options(&self, options: Options) {
        let o = options;
        let web_pens = o.web_pens.into_iter().map(|p| p as usize).collect();
        self.0.set_options(sd_engine::remote::Options {
            notify: o.notify,
            port: o.port,
            notes_side: o.notes_side,
            web_pens,
            web_tools: o.web_tools,
            ndi_name: o.ndi_name,
            ndi_clean: o.ndi_clean,
        })
    }

    pub fn remote_status(&self) -> RemoteStatus {
        let s = self.0.remote_status();
        RemoteStatus { on: s.on, urls: s.urls, viewers: s.viewers, pin: s.pin, error: s.error }
    }

    pub fn remote_set_on(&self, on: bool) {
        self.0.remote_set_on(on)
    }

    pub fn remote_set_pin(&self, pin: String) {
        self.0.remote_set_pin(&pin)
    }

    pub fn revision(&self) -> u64 {
        self.0.revision()
    }

    pub fn ndi_available(&self) -> bool {
        sd_engine::ndi_available()
    }

    pub fn control_status(&self) -> ControlStatus {
        let s = self.0.control_status();
        ControlStatus { on: s.on, key: s.key, port: s.port, clients: s.clients, error: s.error }
    }

    pub fn control_set_on(&self, on: bool) {
        self.0.control_set_on(on)
    }

    pub fn control_new_key(&self) {
        self.0.control_new_key()
    }

    pub fn control_report(&self, json: String) {
        self.0.control_report(&json)
    }

    pub fn control_requests(&self) -> Vec<String> {
        self.0.control_requests()
    }

    pub fn beam_set_on(&self, on: bool) {
        self.0.beam_set_on(on)
    }

    pub fn beam_set_domain(&self, domain: String, cert: String, key: String) -> Result<(), EngineError> {
        self.0.beam_set_domain(&domain, &cert, &key).map_err(EngineError::Failed)
    }

    pub fn beam_clear_domain(&self) -> Result<(), EngineError> {
        self.0.beam_clear_domain().map_err(EngineError::Failed)
    }

    pub fn beam_status(&self) -> BeamStatus {
        let s = self.0.beam_status();
        let phones = s
            .phones
            .into_iter()
            .map(|p| BeamPhone {
                id: p.id,
                number: p.number,
                name: p.name,
                online: p.online,
                no_video: p.no_video,
                video: p.video,
                light: p.light,
            })
            .collect();
        let look = BeamLook { color: s.look.color, pattern: s.look.pattern, screen_only: s.look.screen_only };
        BeamStatus { on: s.on, url: s.url, error: s.error, domain: s.domain, expires: s.expires, address: s.address, phones, look }
    }

    pub fn phone_video(&self) -> Vec<PhoneSample> {
        let named = |(source, s): (String, sd_net::beam::Sample)| PhoneSample {
            phone: s.id.clone(),
            source,
            keyframe: s.keyframe,
            data: s.data.to_vec(),
        };
        self.0.phone_video().into_iter().map(named).collect()
    }

    pub fn phone_keyframe(&self, phone: String) {
        self.0.phone_keyframe(&phone)
    }

    pub fn beam_preview(&self, on: bool) {
        self.0.beam_preview(on)
    }

    pub fn beam_prefer(&self, phone: String) {
        self.0.beam_prefer(&phone)
    }

    /// An empty `phone` means all of them.
    pub fn beam_light(&self, phone: String, on: bool) {
        self.0.beam_light((!phone.is_empty()).then_some(phone.as_str()), on)
    }

    pub fn beam_set_look(&self, look: BeamLook) {
        self.0.beam_set_look(sd_net::beam::Look { color: look.color, pattern: look.pattern, screen_only: look.screen_only })
    }

    pub fn beam_start(&self, bpm: f64, seconds: f64, flashes: u32) {
        self.0.beam_start(bpm, seconds, flashes)
    }

    pub fn beam_sequence(&self, bpm: f64, rows: Vec<u16>) -> u64 {
        self.0.beam_sequence(bpm, &rows)
    }

    pub fn beam_stop(&self) {
        self.0.beam_stop()
    }

    pub fn beam_flash(&self, on_ms: u32) {
        self.0.beam_flash(on_ms)
    }

    pub fn stop(&self) -> Result<(), EngineError> {
        self.0.stop().map_err(EngineError::Failed)
    }
}
