import SwiftUI

/// Every scene, live and small; press one to put it on air.
struct Multiview: View {
    let model: EngineModel
    @AppStorage("fade") private var fade = 500

    var body: some View {
        ScrollView(.horizontal) {
            HStack {
                ForEach(model.show.scenes) { scene in
                    let onAir = scene.id == model.show.program
                    VStack(spacing: 4) {
                        Tile(model: model, scene: scene.id)
                            .frame(width: 192, height: 108)
                            .overlay {
                                Rectangle().stroke(onAir ? Color.red : Color.gray, lineWidth: onAir ? 3 : 1)
                            }
                            .accessibilityHidden(true)
                        Text(scene.name).font(.caption).lineLimit(1)
                    }
                    .frame(width: 192)
                    // Over the picture, which would otherwise take the click.
                    .overlay {
                        Button {
                            model.placing = nil
                            model.send(["c": "scene.go", "id": scene.id, "ms": fade])
                        } label: { Color.clear.contentShape(Rectangle()) }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Show \(scene.name)")
                        .accessibilityValue(onAir ? "On screen" : "")
                    }
                }
            }
            .padding(8)
        }
    }
}

/// One scene drawn by the engine into its own small window.
private struct Tile: NSViewRepresentable {
    let model: EngineModel
    let scene: String
    @MainActor private static var next: UInt32 = 100

    func makeNSView(context: Context) -> NSView {
        guard let engine = model.engine else { return NSView() }
        Self.next += 1
        engine.watch(id: Self.next, scene: scene)
        return MetalView(engine: engine, id: Self.next, takesKeys: false)
    }

    func updateNSView(_ view: NSView, context: Context) {}
}
