// Show control: what is on air, every phone's camera to cut to, and the lights, on one screen.

import SwiftUI

struct ShowControl: View {
    static let id = "control"
    var model: EngineModel
    @AppStorage("fillPhone") private var fill = false

    var body: some View {
        HStack(spacing: 0) {
            VStack(spacing: 0) {
                Program(model: model)
                    .aspectRatio(16 / 9, contentMode: .fit)
                    .padding(8)
                    .accessibilityLabel("What is on air")
                Form {
                    Section("Output") {
                        Button("Back to \(model.backScene?.name ?? "the scene")") { model.goBack() }
                            .disabled(model.show.program != EngineModel.phoneScene || model.backScene == nil)
                        Toggle("Crop phones to fill the screen", isOn: $fill)
                            .onChange(of: fill) { model.fillPhoneScene(fill) }
                        Toggle("Full screen on the other display", isOn: Binding(get: { model.fullScreen }, set: { model.fullScreen = $0 }))
                        if !model.message.isEmpty { Text(model.message).foregroundStyle(.red) }
                    }
                    if let beam = model.beam, beam.on {
                        Section("Sequencer") {
                            Sequencer(model: model)
                        }
                        Section("Lights") {
                            HStack {
                                Button("All on") { model.setPhoneLight("", true) }
                                Button("All off") { model.setPhoneLight("", false) }
                            }
                            LightShow(model: model, beam: beam)
                        }
                    }
                }
                .formStyle(.grouped)
            }
            .frame(width: 420)
            phones
        }
    }

    @ViewBuilder private var phones: some View {
        let online = model.beam?.phones.filter(\.online) ?? []
        if model.beam?.on != true {
            ContentUnavailableView {
                Label("Phones can't join yet", systemImage: "iphone.slash")
            } actions: {
                Button("Let phones join") { model.setBeam(true) }
            }
        } else if online.isEmpty {
            ContentUnavailableView("No phones yet", systemImage: "iphone",
                                   description: Text(model.beam?.url ?? ""))
        } else {
            ScrollView {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 220), spacing: 12)], spacing: 12) {
                    ForEach(online, id: \.id) { phone in
                        tile(phone, live: model.livePhones.contains(phone.id))
                    }
                }
                .padding(12)
            }
            .frame(maxWidth: .infinity)
        }
    }

    /// More have joined than can send video at once.
    private var crowded: Bool { (model.beam?.phones.filter(\.online).count ?? 0) > 8 }

    private func tile(_ phone: BeamPhone, live: Bool) -> some View {
        VStack(spacing: 6) {
            // The button lies over the picture: inside a button's label the picture isn't drawn.
            ZStack {
                Color.black
                Text(phone.noVideo ? "No H.264 video" : crowded && !phone.video ? "Click to preview" : "Connecting…")
                    .foregroundStyle(.gray)
                PhonePicture(model: model, phone: phone.id)
            }
            .aspectRatio(16 / 9, contentMode: .fit)
            .overlay {
                Button { model.goLive(phone, fill: fill) } label: {
                    Rectangle().strokeBorder(live ? .red : .clear, lineWidth: 4).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(phone.noVideo)
                .accessibilityLabel("Put \(phone.name) on air")
                .accessibilityValue(live ? "On air" : "")
            }
            HStack {
                Text("\(phone.number). \(phone.name)").lineLimit(1)
                Text("group \((phone.number - 1) % 4 + 1)").font(.caption).foregroundStyle(.secondary)
                if live { Text("LIVE").bold().foregroundStyle(.red) }
                Spacer()
                Toggle(isOn: Binding(get: { phone.light }, set: { model.setPhoneLight(phone.id, $0) })) {
                    Image(systemName: phone.light ? "flashlight.on.fill" : "flashlight.off.fill")
                        .foregroundStyle(phone.light ? .yellow : .primary)
                }
                .toggleStyle(.button)
                .accessibilityLabel("\(phone.name)'s light")
            }
        }
    }
}

/// The output's own picture, drawn by the engine into one more window.
private struct Program: NSViewRepresentable {
    let model: EngineModel
    // A new number each time, so a closing window's view can't take the new one with it.
    @MainActor private static var next: UInt32 = 1000

    func makeNSView(context: Context) -> NSView {
        guard let engine = model.engine else { return NSView() }
        Self.next += 1
        return MetalView(engine: engine, id: Self.next, takesKeys: false)
    }

    func updateNSView(_ view: NSView, context: Context) {}
}

/// A phone's newest picture. Frames go straight to the layer, not through the model.
private struct PhonePicture: NSViewRepresentable {
    let model: EngineModel
    let phone: String

    private final class Picture: NSView {
        // Clicks belong to the tile's button.
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    func makeNSView(context: Context) -> NSView {
        let view = Picture()
        // Our own layer, set first: AppKit clears the contents of a layer it draws itself.
        let layer = CALayer()
        layer.contentsGravity = .resizeAspect
        view.layer = layer
        view.wantsLayer = true
        return view
    }

    func updateNSView(_ view: NSView, context: Context) {
        model.phoneVideo.preview(view, of: phone)
    }
}
