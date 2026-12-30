import AppKit
import SwiftUI

/// A window into the engine's picture. With `onStroke` it is also the writing surface.
final class MetalView: NSView {
    private let engine: Engine
    private let id: UInt32
    private let metal = CAMetalLayer()
    private var attached = false
    var onStroke: (([String: Any]) -> Void)?

    init(engine: Engine, id: UInt32) {
        self.engine = engine
        self.id = id
        super.init(frame: .zero)
        layer = metal
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layout() {
        super.layout()
        update()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        update()
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        if newWindow == nil, attached {
            engine.detach(id: id)
            attached = false
        }
    }

    private func update() {
        guard window != nil, bounds.width >= 1, bounds.height >= 1 else { return }
        let size = convertToBacking(bounds.size)
        metal.contentsScale = window?.backingScaleFactor ?? 2
        if attached {
            engine.resize(id: id, width: UInt32(size.width), height: UInt32(size.height))
        } else {
            let pointer = UInt64(UInt(bitPattern: Unmanaged.passUnretained(metal).toOpaque()))
            engine.attach(id: id, layer: pointer, width: UInt32(size.width), height: UInt32(size.height))
            attached = true
        }
    }

    /// The pointer in the show's 1920 by 1080 frame, which has its origin at the top left.
    private func point(_ event: NSEvent) -> (x: Double, y: Double, p: Double) {
        let at = convert(event.locationInWindow, from: nil)
        // A mouse reports 1 while pressed; a trackpad or tablet reports how hard.
        return (at.x / bounds.width * 1920, (1 - at.y / bounds.height) * 1080, Double(event.pressure))
    }

    override func mouseDown(with event: NSEvent) {
        let p = point(event)
        onStroke?(["c": "ink.begin", "x": p.x, "y": p.y, "p": p.p])
    }

    override func mouseDragged(with event: NSEvent) {
        let p = point(event)
        onStroke?(["c": "ink.points", "points": [["x": p.x, "y": p.y, "p": p.p]]])
    }

    override func mouseUp(with event: NSEvent) {
        onStroke?(["c": "ink.end"])
    }
}

struct Canvas: NSViewRepresentable {
    let model: EngineModel

    func makeNSView(context: Context) -> NSView {
        guard let engine = model.engine else { return NSView() }
        let view = MetalView(engine: engine, id: 0)
        view.onStroke = { [weak model] in model?.send($0) }
        return view
    }

    func updateNSView(_ view: NSView, context: Context) {}
}
