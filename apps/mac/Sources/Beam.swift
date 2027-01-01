// Beam: phones join over the local network and flash together. The join page is 1.x's own.

import SwiftUI

struct BeamControls: View {
    var model: EngineModel
    @State private var showPhones = false
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        if let beam = model.beam {
            Section("Beam") {
                Toggle("Let phones join", isOn: Binding(get: { beam.on }, set: { model.setBeam($0) }))
                Button("Open the quiz") { openWindow(id: Quiz.id) }
                if !beam.error.isEmpty {
                    Text(beam.error).foregroundStyle(.red)
                }
                if beam.on {
                    Text(beam.url).textSelection(.enabled)
                    Button("Open show control") { openWindow(id: ShowControl.id) }
                    Button("Put the join code on the canvas") { model.addJoinCode() }
                        .disabled(model.show.layers.contains { $0.type == "beamJoin" })
                    let online = beam.phones.filter(\.online).count
                    LabeledContent("Phones", value: "\(online)")
                    // A button, since a DisclosureGroup ignores VoiceOver's press here.
                    if !beam.phones.isEmpty {
                        Button(showPhones ? "Hide the list" : "List them") { showPhones.toggle() }
                        if showPhones {
                            ForEach(beam.phones, id: \.number) { phone in
                                LabeledContent("\(phone.number). \(phone.name)") {
                                    if !phone.online {
                                        Text("gone")
                                    } else if phone.noVideo {
                                        Text("no H.264 video")
                                    } else {
                                        Button("Show camera") { model.addPhoneBox(phone) }
                                            .accessibilityLabel("Show \(phone.name)'s camera")
                                    }
                                }
                            }
                        }
                    }
                    LightShow(model: model, beam: beam)
                }
            }
            BeamDomain(model: model, beam: beam)
        }
    }

}

/// The organization's own certificate, so phones join with nothing to install.
struct BeamDomain: View {
    var model: EngineModel
    var beam: BeamStatus
    @State private var domain = ""
    @State private var certificate: URL?
    @State private var key: URL?
    @State private var refused = ""

    var body: some View {
        Section("Your domain") {
            if beam.domain.isEmpty {
                Text("Phones have to install a certificate first. With one for your own domain they don't.")
                    .foregroundStyle(.secondary)
            } else {
                LabeledContent("Domain", value: beam.domain)
                LabeledContent("Certificate ends", value: beam.expires)
            }
            if !beam.address.isEmpty {
                LabeledContent("Point its DNS record at") { Text(beam.address).textSelection(.enabled) }
            }
            TextField("Domain name", text: $domain, prompt: Text("beam.example.org"))
                .autocorrectionDisabled()
            file("Certificate (full chain)", $certificate)
            file("Private key", $key)
            Button("Use this certificate") {
                guard let certificate, let key else { return }
                refused = model.setBeamDomain(name, certificate: certificate, key: key)
                if refused.isEmpty { (domain, self.certificate, self.key) = ("", nil, nil) }
            }
            .disabled(name.isEmpty || certificate == nil || key == nil)
            if !beam.domain.isEmpty {
                Button("Remove it") { refused = model.clearBeamDomain() }
            }
            if !refused.isEmpty {
                Text(refused).foregroundStyle(.red)
            }
        }
    }

    /// A renewal keeps the name, so it need not be typed again.
    private var name: String { domain.isEmpty ? beam.domain : domain }

    private func file(_ title: String, _ chosen: Binding<URL?>) -> some View {
        LabeledContent(title) {
            Button(chosen.wrappedValue?.lastPathComponent ?? "Choose…") {
                let panel = NSOpenPanel()
                if panel.runModal() == .OK { chosen.wrappedValue = panel.url }
            }
            .accessibilityLabel("Choose the \(title.lowercased()) file")
        }
    }
}

/// The beat controls, used in the side panel and in show control.
struct LightShow: View {
    var model: EngineModel
    var beam: BeamStatus
    @State private var seconds = 30.0
    @State private var flashes = 1
    @State private var taps: [Date] = []

    var body: some View {
        Picker("Color", selection: look(beam, \.color)) {
            ForEach(["white", "warm", "red", "blue"], id: \.self) { Text($0.capitalized).tag($0) }
        }
        Picker("Pattern", selection: look(beam, \.pattern)) {
            ForEach(["all", "alternate", "rolling", "random"], id: \.self) { Text($0.capitalized).tag($0) }
        }
        Toggle("Flash screens, not lights", isOn: look(beam, \.screenOnly))
        Stepper("\(Int(model.bpm)) beats a minute", value: Binding(get: { model.bpm }, set: { model.bpm = $0 }), in: 40...220)
        Button("Tap the tempo", action: tap)
        Stepper("For \(Int(seconds)) seconds", value: $seconds, in: 5...600, step: 5)
        Picker("Flashes a beat", selection: $flashes) {
            ForEach(1...4, id: \.self) { Text("\($0)").tag($0) }
        }
        HStack {
            Button("Start") { model.beamStart(model.bpm, seconds, flashes) }
            Button("Stop") { model.beamStop() }
            Button("Flash") { model.beamFlash() }
        }
    }

    private func look<T>(_ beam: BeamStatus, _ key: WritableKeyPath<BeamLook, T>) -> Binding<T> {
        Binding(get: { beam.look[keyPath: key] }, set: {
            var next = beam.look
            next[keyPath: key] = $0
            model.setBeamLook(next)
        })
    }

    /// The tempo of the last few taps; a pause of 2.5 seconds starts over, as in 1.x.
    private func tap() {
        let now = Date()
        if let last = taps.last, now.timeIntervalSince(last) > 2.5 { taps = [] }
        taps = Array((taps + [now]).suffix(6))
        if taps.count > 1 {
            let beat = now.timeIntervalSince(taps[0]) / Double(taps.count - 1)
            model.bpm = min(220, max(40, (60 / beat).rounded()))
        }
    }
}
