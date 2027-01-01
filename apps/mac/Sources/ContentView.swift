import SwiftUI

struct ContentView: View {
    @Bindable var model: EngineModel
    @AppStorage("multiview") private var multiview = false
    @AppStorage("canvasTools") private var toolsOpen = true
    @Environment(\.openWindow) private var openWindow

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
                            .padding(.bottom, 80).allowsHitTesting(false)
                    }
                }
                .overlay(alignment: toolsOpen ? .bottom : .bottomTrailing) {
                    DrawingTools(model: model, fullScreen: false).padding(12)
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
        .sheet(isPresented: $model.showSetup) { Setup(model: model) }
        .toolbar {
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
            Button("Show control", systemImage: "slider.horizontal.3") { openWindow(id: ShowControl.id) }
                .help("Open show control")
            Toggle("Side panel", systemImage: "sidebar.right", isOn: $model.showControls)
        }
    }
}
