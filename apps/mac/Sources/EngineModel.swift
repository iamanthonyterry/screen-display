import AppKit
import AVFoundation
import Observation
import UniformTypeIdentifiers

/// The app's side of the engine: commands go in, the show comes back.
@MainActor @Observable
final class EngineModel {
    static let pens = ["Red marker", "Highlighter", "White chalk", "Neon cyan", "Green pen", "Blue brush", "Black pen", "Custom", "Eraser"]

    @ObservationIgnored private(set) var engine: Engine?
    @ObservationIgnored private var outputWindow: NSWindow?
    @ObservationIgnored private let folder = ProcessInfo.processInfo.environment["SD_DATA"].map { URL(filePath: $0) }
        ?? URL.applicationSupportDirectory.appending(path: "screen-display-engine-dev")
    private(set) var show = ShowState()
    private(set) var problem = ""
    /// What the engine could not do (camera, picture, NDI), asked for once a second.
    private(set) var engineProblem = ""
    private(set) var midi: MidiStatus?
    private(set) var remote: RemoteStatus?
    private(set) var cameras: [String] = []
    private(set) var screens = NSScreen.screens.map(\.localizedName)

    /// Kept by name, so a display that is unplugged is used again when it comes back.
    var outputScreen = UserDefaults.standard.string(forKey: "outputScreen") ?? "" {
        didSet {
            UserDefaults.standard.set(outputScreen, forKey: "outputScreen")
            placeOutput(reopen: true)
        }
    }
    var showControls = true
    var fullScreen = false { didSet { placeOutput(reopen: false) } }
    var ndi = false { didSet { engine?.setNdi(on: ndi) } }
    var syphon = false { didSet { engine?.setSyphon(on: syphon) } }

    init() {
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
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let engine = self.engine else { return }
                let remote = engine.remoteStatus()
                if remote != self.remote { self.remote = remote }
                let error = engine.stats().error
                if error != self.engineProblem { self.engineProblem = error }
            }
        }
        // Notes arrive on the engine's side; look often enough that the controls keep up.
        midi = engine?.midiStatus()
        remote = engine?.remoteStatus()
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.readMidi() }
        }
        for name in [NSApplication.didChangeScreenParametersNotification, AVCaptureDevice.wasConnectedNotification, AVCaptureDevice.wasDisconnectedNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.devicesChanged() }
            }
        }
    }

    private func shortcut(_ event: NSEvent) -> Bool {
        // Not while typing, and not in the color or file panels.
        guard !(event.window is NSPanel), !(event.window?.firstResponder is NSText),
              event.modifierFlags.intersection([.command, .control, .option]).isEmpty,
              let key = event.charactersIgnoringModifiers?.lowercased()
        else { return false }
        switch key {
        case "f": fullScreen.toggle()
        case "c": send(["c": "ink.clear"])
        case "h": send(["c": "ink.toggle"])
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

    func setRemote(_ on: Bool) {
        engine?.remoteSetOn(on: on)
        remote = engine?.remoteStatus()
    }

    func setRemotePin(_ pin: String) {
        engine?.remoteSetPin(pin: pin)
        remote = engine?.remoteStatus()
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
        placeOutput(reopen: false)
    }

    private func refresh() {
        guard let json = engine?.showJson() else { return }
        do {
            show = try JSONDecoder().decode(ShowState.self, from: Data(json.utf8))
        } catch {
            problem = "The show could not be read: \(error.localizedDescription)"
        }
    }

    /// Drawing commands don't change anything the controls show, and reading the whole drawing
    /// back for every point would be wasted work.
    func send(_ command: [String: Any]) {
        guard let engine, let data = try? JSONSerialization.data(withJSONObject: command) else { return }
        do {
            try engine.command(json: String(decoding: data, as: UTF8.self))
            problem = ""
        } catch {
            problem = error.localizedDescription
        }
        if !["ink.begin", "ink.points", "ink.end"].contains(command["c"] as? String ?? "") {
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

    func useCamera(_ name: String) {
        if show.sources.first(where: { $0.id == "cam" })?.device != name {
            if show.sources.contains(where: { $0.id == "cam" }) {
                send(["c": "source.remove", "id": "cam"])
            }
            send(["c": "source.add", "source": ["id": "cam", "name": "Camera", "kind": "camera", "device": name]])
        }
        send(["c": "background.set", "mode": "camera", "source": "cam", "fit": show.background?.fit ?? "cover"])
    }

    /// The camera the show names; an imported 1.x show says "0", meaning the first one.
    var cameraName: String {
        let device = show.sources.first { $0.id == "cam" }?.device ?? ""
        return cameras.contains(device) ? device : cameras.first ?? ""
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

    func choosePictureBackground() {
        guard let picture = importPicture() else { return }
        send(["c": "background.set", "mode": "image", "file": picture.file, "fit": show.background?.fit ?? "cover"])
    }

    func addPictureLayer() {
        guard let picture = importPicture() else { return }
        let id = "p" + UUID().uuidString.prefix(8)
        // Placed in the middle at half size; "contain" keeps its shape inside that box.
        send(["c": "layer.add", "layer": ["id": id, "name": picture.name, "type": "image", "file": picture.file,
                                          "rect": ["x": 480, "y": 270, "w": 960, "h": 540]]])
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
        window.contentView = LetterboxView(picture)
        window.onEscape = { [weak self] in self?.fullScreen = false }
        window.setFrame(screen.frame, display: true)
        window.makeKeyAndOrderFront(nil)
        outputWindow = window
    }

    func quit() {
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
