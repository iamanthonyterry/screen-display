import AppKit
import SwiftUI
import AVFoundation
import Observation
import UniformTypeIdentifiers

/// The app's side of the engine: commands go in, the show comes back.
@MainActor @Observable
final class EngineModel {
    static let pens = ["Red marker", "Highlighter", "White chalk", "Neon cyan", "Green pen", "Blue brush", "Black pen", "Custom", "Eraser"]

    @ObservationIgnored private(set) var engine: Engine?
    @ObservationIgnored var outputWindow: NSWindow?
    /// The display the output was last opened on, so Canopy hears when it is lost.
    @ObservationIgnored var wantedDisplay = ""
    var canopy: ControlStatus?
    @ObservationIgnored var revision: UInt64 = 0
    @ObservationIgnored private let folder = ProcessInfo.processInfo.environment["SD_DATA"].map { URL(filePath: $0) }
        ?? URL.applicationSupportDirectory.appending(path: "screen-display-engine-dev")
    /// The tempo both the beat show and the sequencer play at.
    var bpm = 120.0 { didSet { if sequenceStart != nil { playSequence() } } }
    /// The sequencer's rows, one per group of phones, sixteen steps each from bit 0.
    var steps: [UInt16] = [0x1111, 0x4444, 0x5555, 0x8080] { didSet { if sequenceStart != nil { playSequence() } } }
    /// When the sequence's first step lands on the phones; nil while it is stopped.
    private(set) var sequenceStart: Date?
    @ObservationIgnored private var ticks = 0
    @ObservationIgnored let phoneVideo = PhoneVideo()
    /// The scene that was on air before a phone took over.
    private(set) var sceneBeforePhone = ""
    /// Keeps macOS from slowing the timers that move video when the app is out of sight.
    @ObservationIgnored private let awake = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep,
                                                                                 reason: "Showing a live picture")
    @ObservationIgnored private(set) lazy var videos = VideoPlayers(folder: folder.appending(path: "media"))
    private(set) var ndiSources: [String] = []
    private(set) var lookingForNdi = false
    private(set) var soundOutputs = VideoPlayers.soundOutputs()
    /// Where video sound goes; empty is the Mac's own choice.
    var soundOutput = UserDefaults.standard.string(forKey: "soundOutput") ?? "" {
        didSet {
            UserDefaults.standard.set(soundOutput, forKey: "soundOutput")
            videos.setSound(soundOutput)
        }
    }
    private(set) var show = ShowState()
    private(set) var problem = ""
    /// What the engine could not do (camera, picture, NDI), asked for once a second.
    private(set) var engineProblem = ""
    private(set) var midi: MidiStatus?
    private(set) var remote: RemoteStatus?
    private(set) var beam: BeamStatus?
    private(set) var cameras: [String] = []
    /// The layer with a box on the canvas, to be moved and resized.
    var placing: String?
    private(set) var options: Options?
    /// 1.x's few words after an action, gone again after a moment.
    private(set) var notice = "" { didSet { outputNotice?.stringValue = notice; outputNotice?.isHidden = notice.isEmpty } }
    @ObservationIgnored private var noticeCount: UInt64 = 0
    @ObservationIgnored private var noticeTimer: Timer?
    @ObservationIgnored private var outputNotice: NSTextField?
    private(set) var screens = NSScreen.screens.map(\.localizedName)

    /// Kept by name, so a display that is unplugged is used again when it comes back.
    var outputScreen = UserDefaults.standard.string(forKey: "outputScreen") ?? "" {
        didSet {
            UserDefaults.standard.set(outputScreen, forKey: "outputScreen")
            placeOutput(reopen: true)
        }
    }
    var showControls = true
    /// The first-run sheet; not in an unattended check, which has nobody to close it.
    var showSetup = !UserDefaults.standard.bool(forKey: "setupDone") && ProcessInfo.processInfo.environment["SD_PROOF"] == nil
    var fullScreen = false {
        didSet {
            if !fullScreen { wantedDisplay = "" }
            fullScreenWaiting = false
            placeOutput(reopen: false)
            saveOutputs()
        }
    }
    var ndi = false {
        didSet {
            engine?.setNdi(on: ndi)
            saveOutputs()
        }
    }
    var syphon = false {
        didSet {
            engine?.setSyphon(on: syphon)
            saveOutputs()
        }
    }

    /// Which outputs are on, kept beside the show so a restart or a crash brings them back.
    private struct Outputs: Codable { var fullScreen, ndi, syphon: Bool }
    @ObservationIgnored private var quitting = false
    /// Full screen was on, and the second display hasn't turned up yet since the restart.
    @ObservationIgnored private var fullScreenWaiting = false

    private func saveOutputs() {
        guard !quitting else { return }
        do {
            let data = try JSONEncoder().encode(Outputs(fullScreen: fullScreen || fullScreenWaiting, ndi: ndi, syphon: syphon))
            try data.write(to: folder.appending(path: "outputs.json"), options: .atomic)
        } catch {
            NSLog("Screen Display could not save its outputs: %@", error.localizedDescription)
        }
    }

    func restoreOutputs() {
        guard let data = try? Data(contentsOf: folder.appending(path: "outputs.json")),
              let was = try? JSONDecoder().decode(Outputs.self, from: data) else { return }
        // Before the others, whose changes save all three.
        fullScreenWaiting = was.fullScreen
        ndi = was.ndi
        syphon = was.syphon
        openWaitingFullScreen()
    }

    /// With one display, full screen would cover the controls.
    private func openWaitingFullScreen() {
        if fullScreenWaiting, NSScreen.screens.count > 1 { fullScreen = true }
    }

    init() {
        bringOver1x()
        do {
            engine = try Engine(dataDir: folder.path)
            refresh()
        } catch {
            problem = error.localizedDescription
        }
        // 1.x's single-key shortcuts, in the main window and on the full-screen output.
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            // The monitor runs on the main thread; NSEvent just isn't marked as allowed to cross.
            nonisolated(unsafe) let pressed = event
            let used = MainActor.assumeIsolated { self?.shortcut(pressed) ?? false }
            return used ? nil : event
        }
        findCameras()
        // In the common run loop modes, so video doesn't stop while a slider or menu is held.
        RunLoop.main.add(Timer(timeInterval: 1.0 / 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let engine = self.engine else { return }
                self.videos.send(to: engine)
                self.phoneVideo.send(to: engine)
            }
        }, forMode: .common)
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let engine = self.engine else { return }
                let remote = engine.remoteStatus()
                if remote != self.remote { self.remote = remote }
                let beam = engine.beamStatus()
                if beam != self.beam { self.beam = beam }
                // Phones are sent two minutes of the sequence, so send it again as it goes.
                self.ticks += 1
                if self.sequenceStart != nil, self.ticks % 30 == 0 { self.playSequence() }
                self.phoneVideo.keep(Set(beam.phones.filter(\.video).map(\.id)))
                // A closed window doesn't always say so, so look.
                engine.beamPreview(on: NSApp.windows.contains { $0.isVisible && $0.identifier?.rawValue.hasPrefix(ShowControl.id) == true })
                // CoreAudio can take most of a second to answer, which would freeze the video.
                Task {
                    let outputs = await Task.detached { VideoPlayers.soundOutputs() }.value
                    if outputs.map(\.id) != self.soundOutputs.map(\.id) { self.soundOutputs = outputs }
                }
                let error = engine.stats().error
                if error != self.engineProblem { self.engineProblem = error }
            }
        }
        // Notes arrive on the engine's side; look often enough that the controls keep up.
        midi = engine?.midiStatus()
        remote = engine?.remoteStatus()
        beam = engine?.beamStatus()
        options = engine?.options()
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.readMidi()
                self?.readNotice()
            }
        }
        // Also while a menu, slider or file panel is held, so Canopy isn't left waiting.
        RunLoop.main.add(Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.serveCanopy() }
        }, forMode: .common)
        for name in [NSApplication.didChangeScreenParametersNotification, AVCaptureDevice.wasConnectedNotification, AVCaptureDevice.wasDisconnectedNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.devicesChanged() }
            }
        }
    }

    private func shortcut(_ event: NSEvent) -> Bool {
        // Page Down and Page Up, as a presentation clicker sends them: also while a name field
        // has the cursor. A held key must not run through the show.
        if !(event.window is NSPanel), event.keyCode == 121 || event.keyCode == 116 {
            if !event.isARepeat { event.keyCode == 121 ? go() : back() }
            return true
        }
        // ⌘Z and ⇧⌘Z, here so they work with the drawing toolbar folded away. A text field keeps its own.
        if !(event.window is NSPanel), !(event.window?.firstResponder is NSText),
           event.charactersIgnoringModifiers?.lowercased() == "z",
           event.modifierFlags.intersection([.command, .control, .option]) == .command {
            send(["c": event.modifierFlags.contains(.shift) ? "ink.redo" : "ink.undo"])
            return true
        }
        // Not while typing, and not in the color or file panels.
        guard !(event.window is NSPanel), !(event.window?.firstResponder is NSText),
              event.modifierFlags.intersection([.command, .control, .option]).isEmpty,
              let key = event.charactersIgnoringModifiers?.lowercased()
        else { return false }
        switch key {
        case "f": fullScreen.toggle()
        case "c": send(["c": "ink.clear"])
        case "h": send(["c": "ink.toggle"])
        case "b": toggleBlank("black")
        // No file panel from a key: it could open over the audience's screen.
        case "l": toggleBlank("logo")
        case "z": send(["c": "ink.undo"])
        case "e": send(["c": "pen.eraser"])
        case "p": send(["c": "pen.next"])
        case "s": showControls.toggle()
        default:
            guard let number = Int(key), (1...Self.pens.count).contains(number) else { return false }
            send(["c": "pen.set", "pen": number - 1])
        }
        return true
    }

    private func readMidi() {
        // A device on the web remote draws and picks pens too.
        if (remote?.viewers ?? 0) > 0 { refresh() }
        guard let next = engine?.midiStatus(), next != midi else { return }
        let played = next.heard != midi?.heard
        midi = next
        if played { refresh() }
    }

    /// This development build keeps a folder of its own, so the settings 1.x exports are copied
    /// into it at each start; the engine reads them only the first time. `SD_1X` names another 1.x folder, for trying it out.
    private func bringOver1x() {
        let env = ProcessInfo.processInfo.environment
        guard env["SD_DATA"] == nil || env["SD_1X"] != nil else { return }
        let old = env["SD_1X"].map { URL(filePath: $0) } ?? URL.applicationSupportDirectory.appending(path: "screen-display")
        let name = "settings-export.json"
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let source = old.appending(path: name), copy = folder.appending(path: name)
        guard FileManager.default.fileExists(atPath: source.path) else { return }
        try? FileManager.default.removeItem(at: copy)
        try? FileManager.default.copyItem(at: source, to: copy)
    }

    private func readNotice() {
        guard let next = engine?.notice(), next.count != noticeCount else { return }
        noticeCount = next.count
        // A notice can follow a change the controls haven't seen, such as one from the web remote.
        refresh()
        guard options?.notify == true else { return }
        notice = next.text
        noticeTimer?.invalidate()
        noticeTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.notice = "" }
        }
    }

    func setOptions(_ edit: (inout Options) -> Void) {
        guard var next = options else { return }
        edit(&next)
        engine?.setOptions(options: next)
        options = engine?.options()
        remote = engine?.remoteStatus()
        if options?.notify == false { notice = "" }
    }

    func setRemote(_ on: Bool) {
        engine?.remoteSetOn(on: on)
        remote = engine?.remoteStatus()
    }

    func setRemotePin(_ pin: String) {
        engine?.remoteSetPin(pin: pin)
        remote = engine?.remoteStatus()
    }

    func setBeam(_ on: Bool) {
        if !on { sequenceStart = nil }
        engine?.beamSetOn(on: on)
        beam = engine?.beamStatus()
    }

    /// Returns why it was refused, or nothing.
    func setBeamDomain(_ domain: String, certificate: URL, key: URL) -> String {
        defer { beam = engine?.beamStatus() }
        do {
            try engine?.beamSetDomain(domain: domain, cert: certificate.path, key: key.path)
            return ""
        } catch {
            return error.localizedDescription
        }
    }

    func clearBeamDomain() -> String {
        defer { beam = engine?.beamStatus() }
        do {
            try engine?.beamClearDomain()
            return ""
        } catch {
            return error.localizedDescription
        }
    }

    func setBeamLook(_ look: BeamLook) {
        engine?.beamSetLook(look: look)
        beam = engine?.beamStatus()
    }

    func beamStart(_ bpm: Double, _ seconds: Double, _ flashes: Int) {
        sequenceStart = nil
        engine?.beamStart(bpm: bpm, seconds: seconds, flashes: UInt32(flashes))
    }

    func beamStop() {
        sequenceStart = nil
        engine?.beamStop()
    }

    func playSequence() {
        // The engine says where the first step falls, so the grid's playhead matches the phones.
        let start = engine?.beamSequence(bpm: bpm, rows: steps) ?? 0
        sequenceStart = start == 0 ? nil : Date(timeIntervalSince1970: Double(start) / 1000)
    }

    func beamFlash(ms: Int = 120) { engine?.beamFlash(onMs: UInt32(ms)) }

    /// Beam's QR code as a layer; it shows nothing while phones can't join.
    func addJoinCode() {
        add(["id": "j" + String(UUID().uuidString.prefix(8)), "name": "Join code", "type": "beamJoin",
             "rect": ["x": 1400, "y": 560, "w": 440, "h": 440]])
    }

    func midiLearn(_ action: String) {
        engine?.midiLearn(action: action)
        readMidi()
    }

    func midiUnbind(_ action: String) {
        engine?.midiUnbind(action: action)
        readMidi()
    }

    func midiSelect(_ input: String) {
        engine?.midiSelect(input: input)
        readMidi()
    }

    private func findCameras() {
        cameras = AVCaptureDevice.DiscoverySession(
            deviceTypes: [.builtInWideAngleCamera, .external, .continuityCamera], mediaType: .video, position: .unspecified
        ).devices.map(\.localizedName)
    }

    private func devicesChanged() {
        findCameras()
        screens = NSScreen.screens.map(\.localizedName)
        openWaitingFullScreen()
        placeOutput(reopen: false)
    }

    func refresh() {
        guard let json = engine?.showJson() else { return }
        do {
            show = try JSONDecoder().decode(ShowState.self, from: Data(json.utf8))
            videos.show(show.playing, sound: soundOutput)
        } catch {
            problem = "The show could not be read: \(error.localizedDescription)"
        }
    }

    /// Drawing commands don't change anything the controls show, and reading the whole drawing
    /// back for every point would be wasted work.
    func send(_ command: [String: Any], reread: Bool = true) {
        guard let engine, let data = try? JSONSerialization.data(withJSONObject: command) else { return }
        do {
            try engine.command(json: String(decoding: data, as: UTF8.self))
            problem = ""
        } catch {
            problem = error.localizedDescription
        }
        if reread, !["ink.begin", "ink.points", "ink.end"].contains(command["c"] as? String ?? "") {
            refresh()
        }
    }

    // MARK: Background

    var message: String {
        if !problem.isEmpty { return problem }
        if engineProblem.hasPrefix("the camera") { return engineProblem + ". To try again, choose Color, then Camera." }
        return engineProblem
    }

    func useColor(_ hex: String) {
        send(["c": "background.set", "mode": "blank", "color": hex])
    }

    /// The show's source for a camera, adding one if there is none. Each camera has its own, so
    /// choosing one for a scene leaves the others' as they were.
    private func cameraSource(_ name: String) -> String? {
        if let have = show.sources.first(where: { $0.device.map(camera) == name }) { return have.id }
        makeRoomForSource()
        let id = "c" + String(UUID().uuidString.prefix(8))
        send(["c": "source.add", "source": ["id": id, "name": name, "kind": "camera", "device": name]])
        return problem.isEmpty ? id : nil
    }

    /// A show holds 16 sources, so those no scene uses any more make room.
    private func makeRoomForSource() {
        let used = Set(show.scenes.flatMap(\.layers).compactMap(\.source))
        for old in show.sources where !used.contains(old.id) {
            send(["c": "source.remove", "id": old.id])
        }
    }

    /// The camera a source's device means; an imported 1.x show says "0", meaning the first one.
    private func camera(_ device: String) -> String {
        cameras.contains(device) ? device : cameras.first ?? device
    }

    func useCamera(_ name: String) {
        guard let id = cameraSource(name) else { return }
        send(["c": "background.set", "mode": "camera", "source": id, "fit": show.background?.fit ?? "cover"])
    }

    /// The camera the background shows, or would.
    var cameraName: String {
        let device = show.sources.first { $0.id == show.background?.source }?.device ?? ""
        return camera(device)
    }

    // MARK: Quiz

    static let quizScene = "quizlive"
    /// The scene that was on air before the quiz took over.
    @ObservationIgnored private var sceneBeforeQuiz = ""

    /// `nil` if they can't be read, so that they are not then saved over.
    func quizQuestions() -> [QuizQuestion]? {
        guard let engine else { return nil }
        do {
            return try decodeQuiz(Data(engine.quizQuestions().utf8))
        } catch {
            problem = error.localizedDescription
            return nil
        }
    }

    private func decodeQuiz(_ data: Data) throws -> [QuizQuestion] {
        var all = try JSONDecoder().decode([QuizQuestion].self, from: data)
        // The editor always shows four boxes.
        for i in all.indices where all[i].answers.count < 4 {
            all[i].answers += Array(repeating: "", count: 4 - all[i].answers.count)
        }
        return all
    }

    func exportQuiz(_ questions: [QuizQuestion]) {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.json]
        panel.nameFieldStringValue = "Quiz.json"
        panel.message = "Saves the questions, to open on another computer."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try JSONEncoder().encode(questions).write(to: url, options: .atomic)
            problem = ""
        } catch {
            problem = error.localizedDescription
        }
    }

    /// The questions in a chosen file, or `nil` if none was chosen or it isn't a quiz.
    func importQuiz() -> [QuizQuestion]? {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.message = "Replaces the questions here. Export them first to keep them."
        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        // The file may be anyone's, and what is returned is saved over the quiz at once.
        guard let data = try? Data(contentsOf: url), var all = try? decodeQuiz(data),
              (1...100).contains(all.count),
              all.allSatisfy({ $0.answers.count == 4 && (0..<4).contains($0.correct) })
        else {
            problem = "That file isn't a quiz"
            return nil
        }
        for i in all.indices { all[i].seconds = min(max(all[i].seconds, 5), 120) }
        problem = ""
        return all
    }

    func saveQuiz(_ questions: [QuizQuestion]) {
        do {
            try engine?.quizSave(json: String(decoding: JSONEncoder().encode(questions), as: UTF8.self))
        } catch {
            problem = error.localizedDescription
        }
    }

    func quizState() -> QuizState {
        let json = engine?.quizView() ?? ""
        return (try? JSONDecoder().decode(QuizState.self, from: Data(json.utf8))) ?? QuizState()
    }

    @discardableResult private func quiz(_ action: String, teams: Int = 0) -> Bool {
        do {
            try engine?.quizDo(action: action, teams: UInt32(teams))
            problem = ""
            return true
        } catch {
            problem = error.localizedDescription
            return false
        }
    }

    /// Lets phones in, opens the lobby and puts the quiz on air in a scene kept for it.
    func startQuiz(teams: Int) {
        if beam?.on != true { setBeam(true) }
        guard quiz("start", teams: teams) else { return }
        if !show.scenes.contains(where: { $0.id == Self.quizScene }) {
            send(["c": "scene.new", "id": Self.quizScene, "name": "Quiz"])
            guard problem.isEmpty else { return }
        }
        if show.program != Self.quizScene {
            sceneBeforeQuiz = show.program
            placing = nil
            send(["c": "scene.go", "id": Self.quizScene])
        }
        if !show.layers.contains(where: { $0.type == "quiz" }) {
            add(["id": "quiz", "name": "Quiz", "type": "quiz", "rect": ["x": 0, "y": 0, "w": 1920, "h": 1080]])
        }
        // The drawing is shared between scenes, so keep it off the questions.
        for ink in show.layers where ink.type == "ink" && ink.visible {
            send(["c": "layer.update", "id": ink.id, "visible": false])
        }
    }

    func nextQuiz(_ phase: String) {
        if phase == "final" { endQuiz() } else { quiz("next") }
    }

    func endQuiz() {
        quiz("end")
        guard show.program == Self.quizScene else { return }
        let back = show.scenes.first { $0.id == sceneBeforeQuiz } ?? show.scenes.first { $0.id != Self.quizScene }
        if let back { send(["c": "scene.go", "id": back.id]) }
    }

    // MARK: Saved shows

    func saveShow() {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.json]
        panel.nameFieldStringValue = "Show.json"
        panel.message = "Saves scenes and cues. The drawing is not saved, and pictures and videos stay on this Mac."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try engine?.saveShowAs(path: url.path)
            problem = ""
        } catch {
            problem = error.localizedDescription
        }
    }

    func openShow() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        panel.message = "Replaces the show on screen and clears the drawing. Save the current show first to keep it."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try engine?.openShow(path: url.path)
            problem = ""
            placing = nil
            sceneBeforePhone = ""
            refresh()
        } catch {
            problem = error.localizedDescription
        }
    }

    // MARK: Cues

    func go() { play(["c": "cue.go"]) }
    func back() { play(["c": "cue.back"]) }
    func jump(_ id: String) { play(["c": "cue.jump", "id": id]) }

    private func play(_ command: [String: Any]) {
        placing = nil
        send(command)
    }

    // MARK: Black and logo

    /// Covers every output, or uncovers it when it is already covered this way.
    func toggleBlank(_ mode: String) {
        send(["c": "blank.set", "mode": show.blank == mode ? "off" : mode])
    }

    func chooseLogo() {
        guard let picture = importPicture() else { return }
        send(["c": "logo.set", "file": picture.file])
    }

    // MARK: Pictures

    /// Copies a chosen picture into the data folder, where the show can name it.
    private func importPicture() -> (file: String, name: String)? {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.png, .jpeg]
        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        let file = "img-\(UUID().uuidString.prefix(8)).\(url.pathExtension.lowercased())"
        let images = folder.appending(path: "images")
        do {
            try FileManager.default.createDirectory(at: images, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: url, to: images.appending(path: file))
        } catch {
            problem = error.localizedDescription
            return nil
        }
        return (file, url.deletingPathExtension().lastPathComponent)
    }

    /// Copies a chosen video into the settings folder and makes a source of it. Returns its id.
    private func importVideo() async -> (id: String, name: String)? {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.mpeg4Movie, .quickTimeMovie, UTType(filenameExtension: "m4v") ?? .mpeg4Movie]
        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        let id = "m" + String(UUID().uuidString.prefix(8))
        let file = "\(id).\(url.pathExtension.lowercased())"
        let media = folder.appending(path: "media")
        do {
            // Off the main thread, which is also handing over the pictures of any video on air.
            try await Task.detached {
                try FileManager.default.createDirectory(at: media, withIntermediateDirectories: true)
                try FileManager.default.copyItem(at: url, to: media.appending(path: file))
            }.value
        } catch {
            problem = error.localizedDescription
            return nil
        }
        makeRoomForSource()
        let name = url.deletingPathExtension().lastPathComponent
        send(["c": "source.add", "source": ["id": id, "name": name, "kind": "video", "file": file]])
        return problem.isEmpty ? (id, name) : nil
    }

    func chooseVideoBackground() {
        let scene = show.program
        Task {
            guard let video = await importVideo() else { return }
            // The scene it was chosen for, even if another is on screen by now.
            send(["c": "background.set", "mode": "live", "source": video.id, "fit": "cover", "scene": scene])
        }
    }

    func addVideoLayer() {
        Task {
            guard let video = await importVideo() else { return }
            add(["id": video.id, "name": video.name, "type": "live", "source": video.id, "rect": ["x": 480, "y": 270, "w": 960, "h": 540]])
        }
    }

    func findNdi() {
        guard let engine, !lookingForNdi else { return }
        lookingForNdi = true
        Task {
            let found = await Task.detached { engine.ndiSources() }.value
            // Not the app's own feeds: showing Program inside itself would loop on air.
            let base = (options?.ndiName).flatMap { $0.isEmpty ? nil : $0 } ?? "Screen Display"
            let host = ProcessInfo.processInfo.hostName.lowercased()
            ndiSources = found.filter { name in
                !(name.lowercased().hasPrefix(host) && ["Program", "Clean"].contains { name.hasSuffix("(\(base) \($0))") })
            }
            lookingForNdi = false
        }
    }

    /// The show's source for an NDI name, adding one if there is none.
    private func ndiSource(_ name: String) -> String? {
        if let have = show.sources.first(where: { $0.source == name }) { return have.id }
        makeRoomForSource()
        let id = "n" + String(UUID().uuidString.prefix(8))
        send(["c": "source.add", "source": ["id": id, "name": name, "kind": "ndi", "source": name]])
        return problem.isEmpty ? id : nil
    }

    func useNdi(_ name: String) {
        guard let id = ndiSource(name) else { return }
        send(["c": "background.set", "mode": "live", "source": id, "fit": show.background?.fit ?? "cover"])
    }

    func addNdiBox(_ name: String) {
        guard let source = ndiSource(name) else { return }
        add(["id": "d" + String(UUID().uuidString.prefix(8)), "name": name, "type": "live", "source": source,
             "rect": ["x": 1232, "y": 668, "w": 640, "h": 360]])
    }

    func choosePictureBackground() {
        guard let picture = importPicture() else { return }
        send(["c": "background.set", "mode": "image", "file": picture.file, "fit": show.background?.fit ?? "cover"])
    }

    func addPictureLayer() {
        guard let picture = importPicture() else { return }
        let id = "p" + UUID().uuidString.prefix(8)
        // Placed in the middle at half size; "contain" keeps its shape inside that box.
        add(["id": id, "name": picture.name, "type": "image", "file": picture.file, "rect": ["x": 480, "y": 270, "w": 960, "h": 540]])
    }

    /// Moves a layer's box. While a drag goes on the show isn't read again.
    func place(_ id: String, _ box: CGRect, done: Bool) {
        send(["c": "layer.update", "id": id, "rect": ["x": box.minX, "y": box.minY, "w": box.width, "h": box.height]], reread: done)
    }

    /// A camera in a small box over everything but the drawing.
    func addCameraBox(_ name: String) {
        guard let source = cameraSource(name) else { return }
        add(["id": "v" + String(UUID().uuidString.prefix(8)), "name": name, "type": "live", "source": source, "fit": "cover",
             "rect": ["x": 1232, "y": 668, "w": 640, "h": 360]])
    }

    /// A box showing a phone's camera. The phone is asked for video while the box is in the show.
    func addPhoneBox(_ phone: BeamPhone) {
        guard let source = phoneSource(phone) else { return }
        add(["id": "v" + String(UUID().uuidString.prefix(8)), "name": phone.name, "type": "live", "source": source, "fit": "cover",
             "rect": ["x": 1232, "y": 668, "w": 640, "h": 360]])
    }

    private func phoneSource(_ phone: BeamPhone) -> String? {
        if let have = show.sources.first(where: { $0.phone == phone.id }) { return have.id }
        makeRoomForSource()
        let id = "p" + String(UUID().uuidString.prefix(8))
        send(["c": "source.add", "source": ["id": id, "name": phone.name, "kind": "phone", "phone": phone.id]])
        return problem.isEmpty ? id : nil
    }

    // MARK: Show control

    static let phoneScene = "phonelive"

    /// The phones whose cameras are on air.
    var livePhones: Set<String> {
        let drawn = Set(show.layers.filter(\.visible).compactMap(\.source))
        return Set(show.sources.filter { drawn.contains($0.id) }.compactMap(\.phone))
    }

    /// Cuts the output to this phone's camera, full screen, in a scene kept for that.
    func goLive(_ phone: BeamPhone, fill: Bool) {
        guard let engine else { return }
        // Cutting to a phone with no picture yet would put black on the output.
        guard let picture = phoneVideo.latest[phone.id] else {
            engine.beamPrefer(phone: phone.id)
            beam = engine.beamStatus()
            problem = "Getting \(phone.name)'s picture. Click again when it shows."
            return
        }
        guard let source = phoneSource(phone) else { return }
        if !show.scenes.contains(where: { $0.id == Self.phoneScene }) {
            send(["c": "scene.new", "id": Self.phoneScene, "name": "Phone camera"])
            guard problem.isEmpty else { return }
        }
        // The drawing is shared between scenes, so keep it off the camera.
        for ink in show.scenes.first(where: { $0.id == Self.phoneScene })?.layers ?? [] where ink.type == "ink" && ink.visible {
            send(["c": "layer.update", "id": ink.id, "visible": false, "scene": Self.phoneScene])
        }
        engine.videoFrame(source: source, buffer: picture)
        send(["c": "background.set", "mode": "live", "source": source, "fit": fill ? "cover" : "contain", "scene": Self.phoneScene])
        guard problem.isEmpty else { return }
        if show.program != Self.phoneScene {
            sceneBeforePhone = show.program
            send(["c": "scene.go", "id": Self.phoneScene])
        }
        beam = engine.beamStatus()
    }

    /// Crops or uncrops the phone already on air.
    func fillPhoneScene(_ fill: Bool) {
        guard show.scenes.contains(where: { $0.id == Self.phoneScene && $0.layers.contains { $0.mode == "live" } }) else { return }
        send(["c": "background.set", "fit": fill ? "cover" : "contain", "scene": Self.phoneScene])
    }

    /// The scene to go back to from a phone.
    var backScene: ShowState.Scene? {
        show.scenes.first { $0.id == sceneBeforePhone } ?? show.scenes.first { $0.id != Self.phoneScene }
    }

    func goBack() {
        if let scene = backScene { send(["c": "scene.go", "id": scene.id]) }
    }

    /// An empty phone means all of them.
    func setPhoneLight(_ phone: String, _ on: Bool) {
        engine?.beamLight(phone: phone, on: on)
        beam = engine?.beamStatus()
    }

    /// A new layer goes just under the drawing, which stays on top.
    private func add(_ layer: [String: Any]) {
        let under = show.layers.firstIndex { $0.type == "ink" }
        send(["c": "layer.add", "layer": layer])
        if let under, let id = layer["id"], problem.isEmpty { send(["c": "layer.move", "id": id, "index": under]) }
    }

    func addWords(_ type: String) {
        let id = type.prefix(1) + UUID().uuidString.prefix(8)
        let box: (Int, Int, Int, Int), size: Int
        switch type {
        case "clock": (box, size) = ((1360, 40, 520, 160), 96)
        case "timer": (box, size) = ((560, 380, 800, 320), 220)
        default: (box, size) = ((160, 780, 1600, 200), 96)
        }
        var layer: [String: Any] = ["id": String(id), "name": type.capitalized, "type": type, "size": size,
                                    "rect": ["x": box.0, "y": box.1, "w": box.2, "h": box.3]]
        if type == "text" { layer["text"] = "Welcome" }
        add(layer)
    }

    // MARK: Full screen

    /// Opens, moves or closes the full-screen picture to match what was asked for and what is
    /// plugged in.
    private func placeOutput(reopen: Bool) {
        let chosen = NSScreen.screens.first { $0.localizedName == outputScreen }
        // With nothing chosen, the last display is the likely projector.
        let screen = outputScreen.isEmpty ? NSScreen.screens.last : chosen
        if let window = outputWindow, reopen || !fullScreen || screen == nil || window.screen != screen {
            window.close()
            window.contentView = nil
            outputWindow = nil
        }
        guard fullScreen, outputWindow == nil, let engine, let screen else { return }
        let window = OutputWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.backgroundColor = .black
        window.level = .statusBar
        // 1.x is drawn on where it is shown, so this takes the pointer as the main window does.
        let picture = MetalView(engine: engine, id: 1)
        picture.onStroke = { [weak self] in self?.send($0) }
        let content = LetterboxView(picture)
        // Over the picture on this screen only; the engine's outputs never carry it.
        let words = NSTextField(labelWithString: notice)
        words.isHidden = notice.isEmpty
        words.font = .systemFont(ofSize: 24, weight: .medium)
        words.textColor = .white
        words.drawsBackground = true
        words.backgroundColor = NSColor(white: 0.1, alpha: 0.9)
        words.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(words)
        NSLayoutConstraint.activate([
            words.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            words.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -90),
        ])
        outputNotice = words
        // The open bar sits in the middle and folds to the bottom right corner.
        var middle: NSLayoutConstraint?, corner: NSLayoutConstraint?
        let tools = NSHostingView(rootView: DrawingTools(model: self, fullScreen: true) { folded in
            // Off first, so the two never hold at once.
            (folded ? middle : corner)?.isActive = false
            (folded ? corner : middle)?.isActive = true
        })
        tools.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(tools)
        let folded = !UserDefaults.standard.bool(forKey: "outputTools")
        middle = tools.centerXAnchor.constraint(equalTo: content.centerXAnchor)
        corner = tools.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16)
        (folded ? corner : middle)?.isActive = true
        NSLayoutConstraint.activate([
            tools.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -16),
        ])
        window.contentView = content
        window.onEscape = { [weak self] in self?.fullScreen = false }
        window.setFrame(screen.frame, display: true)
        window.makeKeyAndOrderFront(nil)
        outputWindow = window
        // Kept when the output falls back to another display, so that reads as lost.
        if reopen || wantedDisplay.isEmpty { wantedDisplay = screen.displayID }
    }

    func quit() {
        quitting = true
        fullScreen = false
        do {
            try engine?.stop()
        } catch {
            NSLog("Screen Display could not save: %@", error.localizedDescription)
        }
    }
}

final class OutputWindow: NSWindow {
    var onEscape: () -> Void = {}
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { onEscape() }
}
