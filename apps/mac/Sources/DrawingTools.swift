// The drawing toolbar over the canvas and the full-screen output, after the web page's. It is this
// Mac's own: NDI, Syphon and the web page never carry it.

import SwiftUI

struct DrawingTools: View {
    var model: EngineModel
    let fullScreen: Bool
    var folded: (Bool) -> Void = { _ in }
    @AppStorage private var open: Bool
    /// The pens' colors in `EngineModel.pens` order, less the custom pen and the eraser.
    private static let colors = ["#ff3b30", "#ffe600", "#ffffff", "#00e5ff", "#34c759", "#0a84ff", "#000000"]

    // Folded to begin with on full screen, since that is often the one the room is watching.
    init(model: EngineModel, fullScreen: Bool, folded: @escaping (Bool) -> Void = { _ in }) {
        self.model = model
        self.fullScreen = fullScreen
        self.folded = folded
        _open = AppStorage(wrappedValue: !fullScreen, fullScreen ? "outputTools" : "canvasTools")
    }

    var body: some View {
        Group {
            if !open {
                capsule { button("Drawing tools", "pencil", size: 22) { open = true } }.opacity(fullScreen ? 0.7 : 1)
            } else if fullScreen {
                capsule { tools }
            } else {
                // A narrow window scrolls the bar sideways, as the web page does.
                ViewThatFits(in: .horizontal) {
                    capsule { tools }
                    ScrollView(.horizontal, showsIndicators: false) { capsule { tools } }
                }
            }
        }
        .environment(\.colorScheme, .dark)
        .onChange(of: open, initial: true) { folded(!open) }
    }

    private func capsule(@ViewBuilder _ content: () -> some View) -> some View {
        HStack(spacing: 4) { content() }
            .padding(8)
            .background(Color(hex: "#14181d").opacity(0.94), in: Capsule())
            // An edge, so it shows on a black picture.
            .overlay(Capsule().strokeBorder(.white.opacity(0.3)).allowsHitTesting(false))
            // A click between the buttons must not draw on the picture underneath.
            .contentShape(Capsule())
            .onTapGesture {}
            .fixedSize()
    }

    @ViewBuilder private var tools: some View {
        ForEach(EngineModel.pens.indices, id: \.self) { pen($0) }
        // The system color panel would open behind the full-screen picture.
        if !fullScreen {
            // Choosing a color also picks the custom pen.
            ColorPicker("Pen color", selection: Binding(get: { Color(hex: model.show.customColor) },
                                                        set: { model.send(["c": "pen.color", "color": $0.hex]) }),
                        supportsOpacity: false)
                .labelsHidden()
        }
        Slider(value: Binding(get: { model.show.size }, set: { model.send(["c": "pen.size", "size": $0]) }), in: 0.5...3)
            .frame(width: 80)
            .accessibilityLabel("Size")
        button("Undo", "arrow.uturn.backward") { model.send(["c": "ink.undo"]) }
        button("Redo", "arrow.uturn.forward") { model.send(["c": "ink.redo"]) }
        button("Clear", "trash") { model.send(["c": "ink.clear"]) }
        button(model.show.ink.hidden ? "Show drawing" : "Hide drawing", model.show.ink.hidden ? "eye.slash" : "eye") {
            model.send(["c": "ink.toggle"])
        }
        if fullScreen {
            button("Leave full screen", "arrow.down.right.and.arrow.up.left") { model.fullScreen = false }
        }
        button("Hide toolbar", "xmark") { open = false }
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

    private func button(_ name: String, _ symbol: String, size: CGFloat = 16, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: size)).frame(width: 32, height: 32).contentShape(Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.white)
        .help(name)
        .accessibilityLabel(name)
    }
}
