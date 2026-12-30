import AppKit
import Observation

/// The app's side of the engine: commands go in, state comes back.
@MainActor @Observable
final class EngineModel {
    static let pens = ["Red marker", "Highlighter", "White chalk", "Neon cyan", "Green pen", "Blue brush", "Black pen", "Custom", "Eraser"]

    @ObservationIgnored private(set) var engine: Engine?
    @ObservationIgnored private var outputWindow: NSWindow?
    private(set) var problem = ""

    var pen = 0 { didSet { if pen != oldValue { send(["c": "pen.set", "pen": pen]) } } }
    var size = 1.0 { didSet { if size != oldValue { send(["c": "pen.size", "size": size]) } } }
    var camera = false { didSet { engine?.setCamera(on: camera) } }
    var ndi = false { didSet { engine?.setNdi(on: ndi) } }
    private(set) var hidden = false

    init() {
        let folder = URL.applicationSupportDirectory.appending(path: "screen-display-engine-dev")
        do {
            let engine = try Engine(dataDir: folder.path)
            self.engine = engine
            let show = (try? JSONSerialization.jsonObject(with: Data(engine.showJson().utf8))) as? [String: Any]
            pen = show?["pen"] as? Int ?? 0
            size = show?["size"] as? Double ?? 1
            hidden = (show?["ink"] as? [String: Any])?["hidden"] as? Bool ?? false
        } catch {
            problem = error.localizedDescription
        }
    }

    func send(_ command: [String: Any]) {
        guard let engine, let data = try? JSONSerialization.data(withJSONObject: command) else { return }
        do {
            try engine.command(json: String(decoding: data, as: UTF8.self))
        } catch {
            problem = error.localizedDescription
        }
    }

    func toggleHidden() {
        hidden.toggle()
        send(["c": hidden ? "ink.hide" : "ink.show"])
    }

    /// The program picture full screen on the last display. Escape closes it.
    func toggleOutput() {
        if let window = outputWindow {
            window.close()
            outputWindow = nil
            return
        }
        guard let engine, let screen = NSScreen.screens.last else { return }
        let window = OutputWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.backgroundColor = .black
        window.level = .statusBar
        window.contentView = MetalView(engine: engine, id: 1)
        window.onEscape = { [weak self] in self?.toggleOutput() }
        window.setFrame(screen.frame, display: true)
        window.makeKeyAndOrderFront(nil)
        outputWindow = window
    }

    func quit() {
        outputWindow?.close()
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
