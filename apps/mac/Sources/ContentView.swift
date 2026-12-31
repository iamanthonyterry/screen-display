import SwiftUI

struct ContentView: View {
    @Bindable var model: EngineModel
    @AppStorage("multiview") private var multiview = false

    var body: some View {
        VStack(spacing: 0) {
            Canvas(model: model)
                .aspectRatio(16 / 9, contentMode: .fit)
                .overlay {
                    if let layer = model.show.layers.first(where: { $0.id == model.placing && !$0.locked }) {
                        Placer(model: model, layer: layer).id(layer.id)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(.black)
                .accessibilityLabel("Writing surface")
                .overlay(alignment: .top) {
                    if model.show.blank != "off" {
                        Text(["black": "Outputs are black", "logo": "Outputs show the logo"][model.show.blank] ?? "Outputs show the test pattern")
                            .padding(.horizontal, 16).padding(.vertical, 8).background(.red, in: Capsule())
                            .foregroundStyle(.white).padding(.top, 16).allowsHitTesting(false)
                    }
                }
                .overlay(alignment: .bottom) {
                    if !model.notice.isEmpty {
                        Text(model.notice).padding(.horizontal, 16).padding(.vertical, 8)
                            .background(.black.opacity(0.85), in: Capsule()).foregroundStyle(.white)
                            .padding(.bottom, 24).allowsHitTesting(false)
                    }
                }
                .onChange(of: model.notice) { _, text in
                    if !text.isEmpty { AccessibilityNotification.Announcement(text).post() }
                }
            if multiview { Multiview(model: model).frame(height: 148) }
            if !model.message.isEmpty {
                Text(model.message).foregroundStyle(.red).padding(4)
            }
        }
        .inspector(isPresented: $model.showControls) {
            Inspector(model: model).inspectorColumnWidth(min: 260, ideal: 300, max: 400)
        }
        .toolbar {
            Picker("Pen", selection: Binding(get: { model.show.pen }, set: { model.send(["c": "pen.set", "pen": $0]) })) {
                ForEach(EngineModel.pens.indices, id: \.self) { Text(EngineModel.pens[$0]).tag($0) }
            }
            // Choosing a color also picks the custom pen.
            ColorPicker("Pen color", selection: Binding(get: { Color(hex: model.show.customColor) },
                                                        set: { model.send(["c": "pen.color", "color": $0.hex]) }),
                        supportsOpacity: false)
            Slider(value: Binding(get: { model.show.size }, set: { model.send(["c": "pen.size", "size": $0]) }), in: 0.5...3) {
                Text("Size")
            }
            .frame(width: 120)
            Button("Undo", systemImage: "arrow.uturn.backward") { model.send(["c": "ink.undo"]) }
                .keyboardShortcut("z")
            Button("Redo", systemImage: "arrow.uturn.forward") { model.send(["c": "ink.redo"]) }
                .keyboardShortcut("z", modifiers: [.command, .shift])
            Button("Clear", systemImage: "trash") { model.send(["c": "ink.clear"]) }
            Button(model.show.ink.hidden ? "Show drawing" : "Hide drawing", systemImage: model.show.ink.hidden ? "eye.slash" : "eye") {
                model.send(["c": "ink.toggle"])
            }
            Toggle("Black", systemImage: "moon.fill", isOn: Binding(get: { model.show.blank == "black" },
                                                                    set: { _ in model.toggleBlank("black") }))
                .help("Black on every output (B)")
            Toggle("Logo", systemImage: "seal", isOn: Binding(get: { model.show.blank == "logo" }, set: { _ in
                // The first press asks for the picture.
                if model.show.logo.isEmpty { model.chooseLogo() }
                if !model.show.logo.isEmpty { model.toggleBlank("logo") }
            }))
                .help("Logo on every output (L)")
            Toggle("NDI", systemImage: "antenna.radiowaves.left.and.right", isOn: $model.ndi)
            Toggle("Syphon", systemImage: "rectangle.on.rectangle", isOn: $model.syphon)
            Toggle("Full screen output", systemImage: "rectangle.inset.filled", isOn: $model.fullScreen)
            Toggle("Controls", systemImage: "sidebar.right", isOn: $model.showControls)
        }
    }
}
