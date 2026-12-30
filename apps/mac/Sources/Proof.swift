import AppKit

/// An unattended check: `SD_PROOF=<seconds>` turns on the camera, NDI and the full-screen output,
/// draws and resizes the window, writes what the engine counted to `SD_PROOF_FILE` and quits.
@MainActor
enum Proof {
    static func startIfAsked(_ model: EngineModel) {
        let env = ProcessInfo.processInfo.environment
        guard let seconds = env["SD_PROOF"].flatMap(Int.init), let file = env["SD_PROOF_FILE"] else { return }
        Task {
            try? await Task.sleep(for: .seconds(1))
            model.camera = true
            model.ndi = true
            var lines: [String] = []
            @MainActor func record(_ label: String) {
                guard let s = model.engine?.stats() else { return }
                lines.append("\(label): windows \(s.windows), frames \(s.frames), late \(s.late), missed presents \(s.missedPresents), "
                    + "ndi sent \(s.ndiSent) dropped \(s.ndiDropped), camera frames \(s.cameraFrames), error [\(s.error)]")
            }
            for step in 0..<seconds * 10 {
                // First half: the window alone. Second half: the full-screen output too.
                if step == seconds * 5 {
                    record("window only")
                    model.toggleOutput()
                }
                let x = 200 + Double(step * 23 % 1500)
                let y = 540 + 300 * sin(Double(step) / 4)
                if step % 20 == 0 {
                    model.send(["c": "ink.begin", "x": x, "y": y, "p": 1])
                } else {
                    model.send(["c": "ink.points", "points": [["x": x, "y": y, "p": 0.8]]])
                }
                if step % 20 == 19 { model.send(["c": "ink.end"]) }
                if step % 50 == 49, let window = NSApp.windows.first(where: { !($0 is OutputWindow) && $0.isVisible }) {
                    var frame = window.frame
                    frame.size.width = step % 100 == 49 ? 900 : 1200
                    frame.size.height = step % 100 == 49 ? 600 : 760
                    window.setFrame(frame, display: true)
                }
                try? await Task.sleep(for: .milliseconds(100))
            }
            record("with full screen")
            lines.append("screens \(NSScreen.screens.count), app [\(model.problem)]")
            try? lines.joined(separator: "\n").write(toFile: file, atomically: true, encoding: .utf8)
            NSApp.terminate(nil)
        }
    }
}
