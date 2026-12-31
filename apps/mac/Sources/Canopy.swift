// Canopy controls the app over the engine's connection. Commands for the show run in the engine;
// the outputs, web remote and Beam are the app's, so it reports how they stand and does what's asked.

import AppKit
import SwiftUI

extension NSScreen {
    /// The system's number for this display, which 1.x gives Canopy too.
    var displayID: String {
        (deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.stringValue ?? ""
    }
}

extension EngineModel {
    private static let hasSyphon = Bundle.main.privateFrameworksURL.map {
        FileManager.default.fileExists(atPath: $0.appending(path: "Syphon.framework").path)
    } ?? false

    func serveCanopy() {
        guard let engine else { return }
        let next = engine.controlStatus()
        if next != canopy { canopy = next }
        guard next.on else { return }
        for request in engine.controlRequests() {
            if let request = (try? JSONSerialization.jsonObject(with: Data(request.utf8))) as? [String: Any] { run(request) }
        }
        // Read the show again only when a command has changed it.
        let changed = engine.revision()
        if changed != revision {
            revision = changed
            refresh()
        }
        if let data = try? JSONSerialization.data(withJSONObject: report(), options: .sortedKeys) {
            engine.controlReport(json: String(decoding: data, as: UTF8.self))
        }
    }

    func setCanopy(_ on: Bool) {
        engine?.controlSetOn(on: on)
        serveCanopy()
    }

    func newCanopyKey() {
        engine?.controlNewKey()
        serveCanopy()
    }

    private func run(_ request: [String: Any]) {
        switch request["c"] as? String {
        case "canvas.output":
            // As in 1.x, the output asked for is the only one.
            let target = request["target"] as? String ?? "window"
            ndi = target == "ndi"
            syphon = target == "syphon"
            if let screen = NSScreen.screens.first(where: { $0.displayID == target }) {
                outputScreen = screen.localizedName
                fullScreen = true
            } else {
                fullScreen = false
            }
        case "remote.set": setRemote(request["on"] as? Bool ?? false)
        case "beam.open": setBeam(true)
        case "beam.close": setBeam(false)
        case "beam.color":
            guard var look = beam?.look, let color = request["color"] as? String else { return }
            look.color = color
            setBeamLook(look)
        case "beam.start":
            let bpm = request["bpm"] as? Double ?? 120
            // Half a beat short of the next one, so the count is the one asked for.
            beamStart(bpm, ((request["beats"] as? Double ?? 64) - 0.5) * 60 / bpm, request["flashes"] as? Int ?? 1)
        case "beam.stop": beamStop()
        case "beam.flash": beamFlash(ms: request["ms"] as? Int ?? 120)
        default: break
        }
    }

    /// The `output`, `beam` and `remote` parts of protocol 1's status.
    private func report() -> [String: Any] {
        let screens = NSScreen.screens
        let shown = outputWindow?.screen?.displayID ?? ""
        let target = !shown.isEmpty ? shown : ndi ? "ndi" : syphon ? "syphon" : "window"
        let label = screens.first { $0.displayID == target }?.localizedName
            ?? ["ndi": "NDI", "syphon": "Syphon"][target] ?? "Window"
        return [
            "output": [
                "target": target, "label": label, "wanted": wantedDisplay.isEmpty ? target : wantedDisplay,
                "note": "", "error": engineProblem, "ndiSize": "1080",
                "displays": screens.map { ["id": $0.displayID, "label": $0.localizedName] },
                "available": ["ndi": engine?.ndiAvailable() == true, "syphon": Self.hasSyphon],
            ] as [String: Any],
            "beam": [
                "available": true, "reason": beam?.error ?? "", "open": beam?.on == true, "mode": "show",
                "color": beam?.look.color ?? "white", "phones": beam?.phones.filter(\.online).count ?? 0,
                "joinUrl": beam?.url ?? "", "locked": false,
            ] as [String: Any],
            "remote": ["on": remote?.on == true && remote?.error.isEmpty == true, "error": remote?.error ?? "", "viewers": Int(remote?.viewers ?? 0)] as [String: Any],
        ]
    }
}

struct CanopyControls: View {
    var model: EngineModel

    var body: some View {
        if let canopy = model.canopy {
            Section("Canopy") {
                Toggle("Let Canopy control this app", isOn: Binding(get: { canopy.on }, set: { model.setCanopy($0) }))
                if !canopy.error.isEmpty {
                    Text(canopy.error).foregroundStyle(.red)
                }
                if canopy.on {
                    LabeledContent("Pairing key") { Text(canopy.key).monospaced().textSelection(.enabled) }
                    Button("New key") { model.newCanopyKey() }
                    LabeledContent("Port", value: String(canopy.port))
                    LabeledContent("Connected", value: canopy.clients.isEmpty ? "none" : canopy.clients.joined(separator: ", "))
                }
            }
        }
    }
}
