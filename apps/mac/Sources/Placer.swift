import SwiftUI

/// The box of the layer being placed, over the canvas: drag it to move it, or its corner to resize.
/// It is the app's own, so it never reaches the outputs.
struct Placer: View {
    let model: EngineModel
    let layer: ShowState.Layer
    @State private var start: CGRect?
    @State private var dragged: CGRect?

    var body: some View {
        GeometryReader { space in
            let scale = space.size.width / 1920
            let box = dragged ?? layer.rect.cg
            ZStack(alignment: .topLeading) {
                // Catches the pointer, so nothing is drawn while a layer is being placed.
                Color.black.opacity(0.001)
                Rectangle().stroke(.yellow, lineWidth: 2).contentShape(Rectangle())
                    .frame(width: box.width * scale, height: box.height * scale)
                    .offset(x: box.minX * scale, y: box.minY * scale)
                    .gesture(drag(scale) { Placement.move($0, by: $1) })
                Circle().fill(.yellow).frame(width: 18, height: 18)
                    .offset(x: box.maxX * scale - 9, y: box.maxY * scale - 9)
                    .gesture(drag(scale) { Placement.resize($0, by: $1) })
            }
        }
        .accessibilityHidden(true) // The buttons in the layer list place it without a pointer.
    }

    private func drag(_ scale: CGFloat, _ change: @escaping (CGRect, CGSize) -> CGRect) -> some Gesture {
        DragGesture(coordinateSpace: .global)
            .onChanged { value in
                let from = start ?? layer.rect.cg
                start = from
                let next = change(from, CGSize(width: value.translation.width / scale, height: value.translation.height / scale))
                dragged = next
                model.place(layer.id, next, done: false)
            }
            .onEnded { _ in
                if let dragged { model.place(layer.id, dragged, done: true) }
                (start, dragged) = (nil, nil)
            }
    }
}

/// Where a box lands in the 1920 by 1080 frame: edges and thirds pull it in.
enum Placement {
    static let reach: CGFloat = 24
    static let across: [CGFloat] = [0, 640, 960, 1280, 1920]
    static let down: [CGFloat] = [0, 360, 540, 720, 1080]

    /// The nearest pull for any of `points`, as how far to shift.
    static func pull(_ points: [CGFloat], _ lines: [CGFloat]) -> CGFloat {
        let shifts = points.flatMap { p in lines.map { $0 - p } }.filter { abs($0) <= reach }
        return shifts.min { abs($0) < abs($1) } ?? 0
    }

    static func move(_ box: CGRect, by: CGSize) -> CGRect {
        var next = box.offsetBy(dx: by.width, dy: by.height)
        next.origin.x += pull([next.minX, next.midX, next.maxX], across)
        next.origin.y += pull([next.minY, next.midY, next.maxY], down)
        next.origin.x = min(max(next.minX, 0), 1920 - next.width)
        next.origin.y = min(max(next.minY, 0), 1080 - next.height)
        return next
    }

    static func resize(_ box: CGRect, by: CGSize) -> CGRect {
        var right = box.maxX + by.width, bottom = box.maxY + by.height
        right += pull([right], across)
        bottom += pull([bottom], down)
        return CGRect(x: box.minX, y: box.minY, width: min(max(right - box.minX, 80), 1920 - box.minX),
                      height: min(max(bottom - box.minY, 45), 1080 - box.minY))
    }
}
