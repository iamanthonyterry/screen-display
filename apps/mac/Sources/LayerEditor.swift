import SwiftUI

/// The words, colors and timer controls of one text, clock or timer layer.
struct LayerEditor: View {
    let model: EngineModel
    let layer: ShowState.Layer
    @State private var words = ""
    @State private var minutes = ""

    var body: some View {
        VStack(alignment: .leading) {
            Group {
            if layer.type == "text" {
                HStack {
                    TextField("Words", text: $words, axis: .vertical).onSubmit { change("text", words) }
                    Button("Set") { change("text", words) }.accessibilityLabel("Set the words of \(layer.name)")
                }
            }
            ColorPicker("Color", selection: Binding(get: { Color(hex: layer.color ?? "#ffffff") }, set: { change("color", $0.hex) }),
                        supportsOpacity: false)
            Toggle("Box behind", isOn: Binding(get: { layer.fill != nil }, set: { change("fill", $0 ? "#000000" : nil) }))
            if let fill = layer.fill {
                ColorPicker("Box color", selection: Binding(get: { Color(hex: fill) }, set: { change("fill", $0.hex) }), supportsOpacity: false)
            }
            Slider(value: Binding(get: { layer.size ?? 96 }, set: { change("size", $0) }), in: 24...400) { Text("Size") }
            if layer.type == "clock" {
                Toggle("Seconds", isOn: Binding(get: { layer.seconds ?? false }, set: { change("seconds", $0) }))
                Toggle("24-hour", isOn: Binding(get: { layer.hour24 ?? false }, set: { change("hour24", $0) }))
            }
            if layer.type == "timer" {
                Picker("Count", selection: Binding(get: { layer.down ?? true }, set: { change("down", $0) })) {
                    Text("Down").tag(true)
                    Text("Up").tag(false)
                }
                if layer.down ?? true {
                    HStack {
                        TextField("Minutes", text: $minutes).onSubmit(setMinutes)
                        Button("Set", action: setMinutes).accessibilityLabel("Set the minutes of \(layer.name)")
                    }
                }
            }
            }
            .disabled(layer.locked)
            // A locked timer still runs.
            if layer.type == "timer" {
                HStack {
                    Button(layer.since == nil ? "Start" : "Pause") { timer(layer.since == nil ? "start" : "pause") }
                    Button("Reset") { timer("reset") }
                }
            }
        }
        .onAppear {
            words = layer.text ?? ""
            minutes = String(format: "%g", Double(layer.duration ?? 300) / 60)
        }
    }

    private func setMinutes() {
        guard let value = Double(minutes), value >= 0, value <= 1440 else { return }
        change("duration", Int(value * 60))
    }

    private func timer(_ action: String) {
        model.send(["c": "timer.set", "id": layer.id, "action": action])
    }

    /// The engine takes a layer's content whole, so the rest goes back as it was.
    private func change(_ key: String, _ value: Any?) {
        var content = layer.content
        content[key] = value
        model.send(["c": "layer.update", "id": layer.id, "content": content])
    }
}
