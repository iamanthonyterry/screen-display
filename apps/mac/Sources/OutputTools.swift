// The drawing toolbar on the full-screen output, after the web page's. It is this screen's own:
// NDI, Syphon and the web page never carry it.

import SwiftUI

struct OutputTools: View {
    var model: EngineModel
    // Folded away to begin with, since this screen is often the one the room is watching.
    @AppStorage("outputTools") private var open = false
    /// The pens' colors in `EngineModel.pens` order, less the custom pen and the eraser.
    private static let colors = ["#ff3b30", "#ffe600", "#ffffff", "#00e5ff", "#34c759", "#0a84ff", "#000000"]

    var body: some View {
        HStack(spacing: 8) {
            if open {
                ForEach(EngineModel.pens.indices, id: \.self) { pen($0) }
                Slider(value: Binding(get: { model.show.size }, set: { model.send(["c": "pen.size", "size": $0]) }), in: 0.5...3)
                    .frame(width: 110)
                    .accessibilityLabel("Size")
                button("Undo", "arrow.uturn.backward") { model.send(["c": "ink.undo"]) }
                button("Redo", "arrow.uturn.forward") { model.send(["c": "ink.redo"]) }
                button("Clear", "trash") { model.send(["c": "ink.clear"]) }
                button(model.show.ink.hidden ? "Show drawing" : "Hide drawing", model.show.ink.hidden ? "eye.slash" : "eye") {
                    model.send(["c": "ink.toggle"])
                }
                button("Leave full screen", "arrow.down.right.and.arrow.up.left") { model.fullScreen = false }
                button("Hide toolbar", "xmark") { open = false }
            } else {
                button("Drawing tools", "pencil") { open = true }.opacity(0.5)
            }
        }
        .padding(8)
        .background(.black.opacity(open ? 0.85 : 0.4), in: Capsule())
        .environment(\.colorScheme, .dark)
        .fixedSize()
    }

    private func pen(_ i: Int) -> some View {
        let eraser = i == EngineModel.pens.count - 1
        return Button { model.send(["c": "pen.set", "pen": i]) } label: {
            Group {
                if eraser {
                    Image(systemName: "eraser")
                } else {
                    Circle().fill(Color(hex: i < Self.colors.count ? Self.colors[i] : model.show.customColor))
                        .overlay(Circle().strokeBorder(.white.opacity(0.35)))
                        .frame(width: 20, height: 20)
                }
            }
            .frame(width: 32, height: 32)
            .overlay { if model.show.pen == i { Circle().strokeBorder(Color.accentColor, lineWidth: 2) } }
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help(EngineModel.pens[i])
        .accessibilityLabel(EngineModel.pens[i])
        .accessibilityAddTraits(model.show.pen == i ? .isSelected : [])
    }

    private func button(_ name: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 16)).frame(width: 32, height: 32).contentShape(Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.white)
        .help(name)
        .accessibilityLabel(name)
    }
}
