import SwiftUI

struct ContentView: View {
    @Bindable var model: EngineModel

    var body: some View {
        VStack(spacing: 0) {
            Canvas(model: model)
                .aspectRatio(16 / 9, contentMode: .fit)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(.black)
                .accessibilityLabel("Writing surface")
            if !model.problem.isEmpty {
                Text(model.problem).foregroundStyle(.red).padding(4)
            }
        }
        .toolbar {
            Picker("Pen", selection: $model.pen) {
                ForEach(EngineModel.pens.indices, id: \.self) { Text(EngineModel.pens[$0]).tag($0) }
            }
            Slider(value: $model.size, in: 0.5...3) { Text("Size") }.frame(width: 120)
            Button("Undo", systemImage: "arrow.uturn.backward") { model.send(["c": "ink.undo"]) }
                .keyboardShortcut("z")
            Button("Redo", systemImage: "arrow.uturn.forward") { model.send(["c": "ink.redo"]) }
                .keyboardShortcut("z", modifiers: [.command, .shift])
            Button("Clear", systemImage: "trash") { model.send(["c": "ink.clear"]) }
            Button(model.hidden ? "Show drawing" : "Hide drawing", systemImage: model.hidden ? "eye.slash" : "eye") {
                model.toggleHidden()
            }
            Toggle("Camera", systemImage: "camera", isOn: $model.camera)
            Toggle("NDI", systemImage: "antenna.radiowaves.left.and.right", isOn: $model.ndi)
            Button("Full screen output", systemImage: "rectangle.inset.filled") { model.toggleOutput() }
        }
    }
}
