import SwiftUI

/// The show's scenes: press one to put it on air, with a cut or a fade.
struct Scenes: View {
    let model: EngineModel
    @AppStorage("fade") private var fade = 500
    @State private var name = ""
    @AppStorage("multiview") private var multiview = false

    var body: some View {
        Section("Scenes") {
            ForEach(model.show.scenes) { scene in
                let onAir = scene.id == model.show.program
                HStack {
                    Button {
                        model.placing = nil
                        model.send(["c": "scene.go", "id": scene.id, "ms": fade])
                    } label: {
                        Label(scene.name, systemImage: onAir ? "checkmark.circle.fill" : "circle").frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .accessibilityValue(onAir ? "On screen" : "")
                    Button("Remove \(scene.name)", systemImage: "minus.circle") { model.send(["c": "scene.remove", "id": scene.id]) }
                        .labelStyle(.iconOnly).buttonStyle(.plain)
                        .disabled(onAir)
                }
            }
            Picker("Change with", selection: $fade) {
                Text("Cut").tag(0)
                Text("Fade").tag(500)
                Text("Slow fade").tag(1500)
            }
            Toggle("Show multiview", isOn: $multiview)
            HStack {
                Button("New scene") { add(from: nil) }
                Button("Copy this scene") { add(from: model.show.program) }
            }
            HStack {
                TextField("Scene name", text: $name).onSubmit(rename)
                Button("Rename", action: rename)
            }
        }
        .onChange(of: onAirName, initial: true) { name = onAirName }
    }

    private var onAirName: String { model.show.scenes.first { $0.id == model.show.program }?.name ?? "" }

    private func rename() {
        let wanted = name.trimmingCharacters(in: .whitespaces)
        if !wanted.isEmpty { model.send(["c": "scene.rename", "id": model.show.program, "name": wanted]) }
    }

    /// The new scene goes on screen, ready to be filled.
    private func add(from: String?) {
        let id = "s" + String(UUID().uuidString.prefix(8))
        var command: [String: Any] = ["c": "scene.new", "id": id, "name": "Scene \(model.show.scenes.count + 1)"]
        command["from"] = from
        model.send(command)
        if model.problem.isEmpty { model.send(["c": "scene.go", "id": id, "ms": fade]) }
    }
}
