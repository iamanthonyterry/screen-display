import AppKit
import SwiftUI

/// A window into the engine's picture. With `onStroke` it is also the writing surface.
final class MetalView: NSView {
    private let engine: Engine
    private let id: UInt32
    private let metal = CAMetalLayer()
    private var attached = false
    var onStroke: (([String: Any]) -> Void)?
    private var taps = TripleTap()
    private let takesKeys: Bool

    init(engine: Engine, id: UInt32, takesKeys: Bool = true) {
        self.takesKeys = takesKeys
        self.engine = engine
        self.id = id
        super.init(frame: .zero)
        layer = metal
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // The first click on a window that isn't in front draws, rather than only raising it.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func layout() {
        super.layout()
        update()
    }

    // The canvas holds the keyboard, or a text field in the controls would swallow 1.x's shortcuts.
    override var acceptsFirstResponder: Bool { takesKeys }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard takesKeys else { return }
        // After SwiftUI has chosen a field of its own.
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            window?.makeFirstResponder(self)
        }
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
        window?.makeFirstResponder(self)
        if taps.down(at: event.locationInWindow, time: event.timestamp) {
            onStroke?(["c": "ink.clear"])
            return
        }
        let p = point(event)
        onStroke?(["c": "ink.begin", "x": p.x, "y": p.y, "p": p.p])
    }

    override func mouseDragged(with event: NSEvent) {
        taps.moved(to: event.locationInWindow)
        let p = point(event)
        onStroke?(["c": "ink.points", "points": [["x": p.x, "y": p.y, "p": p.p]]])
    }

    override func mouseUp(with event: NSEvent) {
        taps.up(at: event.locationInWindow, time: event.timestamp)
        onStroke?(["c": "ink.end"])
    }
}

/// 1.x's gesture: a third quick tap in the same place clears the drawing.
struct TripleTap {
    private var downAt = CGPoint.zero, downTime = 0.0, travel = 0.0, last = CGPoint.zero
    private var count = 0, tapAt = CGPoint.zero, tapTime = 0.0

    private func isNear(_ point: CGPoint, _ time: Double) -> Bool {
        time - tapTime < 0.35 && hypot(point.x - tapAt.x, point.y - tapAt.y) < 40
    }

    /// True when this press is the third tap, which clears instead of drawing.
    mutating func down(at point: CGPoint, time: Double) -> Bool {
        if count >= 2, isNear(point, time) {
            count = 0
            travel = .infinity
            return true
        }
        (downAt, last, downTime, travel) = (point, point, time, 0)
        return false
    }

    mutating func moved(to point: CGPoint) {
        travel += hypot(point.x - last.x, point.y - last.y)
        last = point
    }

    mutating func up(at point: CGPoint, time: Double) {
        guard travel < 10, time - downTime < 0.25 else {
            count = 0
            return
        }
        count = isNear(point, time) ? count + 1 : 1
        (tapAt, tapTime) = (point, time)
    }
}

/// Black around a 16:9 picture, so a display of another shape shows it undistorted.
final class LetterboxView: NSView {
    private let picture: MetalView

    init(_ picture: MetalView) {
        self.picture = picture
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = .black
        addSubview(picture)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layout() {
        super.layout()
        let width = min(bounds.width, bounds.height * 16 / 9)
        let size = CGSize(width: width, height: width * 9 / 16)
        picture.frame = CGRect(origin: CGPoint(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2), size: size)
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
