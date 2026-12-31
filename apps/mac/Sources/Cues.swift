import SwiftUI

/// The order of a service: Go and Back step through it.
struct Cues: View {
    let model: EngineModel
    @AppStorage("fade") private var fade = 500
    @State private var name = ""

    var body: some View {
        Section("Cues") {
            ForEach(Array(model.show.cues.enumerated()), id: \.element.id) { index, cue in
                row(index, cue)
            }
            HStack {
                Button("Back", systemImage: "chevron.left") { model.back() }.help("Previous cue (Page Up)")
                Spacer()
                Button("Go", systemImage: "play.fill") { model.go() }.buttonStyle(.borderedProminent).help("Next cue (Page Down)")
                    .disabled(model.show.nextCue == nil)
            }
            Menu("Add cue") {
                ForEach(model.show.scenes) { scene in
                    Button(scene.name) {
                        model.send(["c": "cue.add", "id": "q" + String(UUID().uuidString.prefix(8)), "scene": scene.id, "ms": fade])
                    }
                }
            }
            if !model.show.cue.isEmpty {
                HStack {
                    TextField("Cue name", text: $name).onSubmit(rename)
                    Button("Rename", action: rename)
                }
            }
        }
        .onChange(of: model.show.cue, initial: true) { name = current?.name ?? "" }
    }

    private var current: ShowState.Cue? { model.show.cues.first { $0.id == model.show.cue } }

    private func row(_ index: Int, _ cue: ShowState.Cue) -> some View {
        let missing = !model.show.has(scene: cue.scene)
        // A scene button or a phone cut can change the screen without moving the list.
        let played = cue.id == model.show.cue
        let state = missing ? "Scene removed" : played ? (cue.scene == model.show.program ? "On screen" : "Last played")
            : cue.id == model.show.nextCue?.id ? "Next" : ""
        let icon = ["On screen": "checkmark.circle.fill", "Last played": "checkmark.circle",
                    "Scene removed": "exclamationmark.triangle", "Next": "arrow.right.circle"][state] ?? "circle"
        return HStack {
            Button {
                model.jump(cue.id)
            } label: {
                Label("\(index + 1)  \(cue.name)", systemImage: icon).frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .disabled(missing)
            .accessibilityValue(state)
            .help(state)
            Menu {
                Picker("Change with", selection: Binding(get: { cue.ms }, set: { model.send(["c": "cue.update", "id": cue.id, "ms": $0]) })) {
                    Text("Cut").tag(0)
                    Text("Fade").tag(500)
                    Text("Slow fade").tag(1500)
                }
                Button("Move up") { model.send(["c": "cue.move", "id": cue.id, "by": -1]) }.disabled(index == 0)
                Button("Move down") { model.send(["c": "cue.move", "id": cue.id, "by": 1]) }.disabled(index == model.show.cues.count - 1)
                Button("Remove", role: .destructive) { model.send(["c": "cue.remove", "id": cue.id]) }
            } label: {
                Label("Cue \(index + 1) options", systemImage: "ellipsis.circle")
            }
            .labelStyle(.iconOnly).menuStyle(.borderlessButton).fixedSize()
        }
    }

    private func rename() {
        let wanted = name.trimmingCharacters(in: .whitespaces)
        if !wanted.isEmpty, !model.show.cue.isEmpty { model.send(["c": "cue.update", "id": model.show.cue, "name": wanted]) }
    }
}
