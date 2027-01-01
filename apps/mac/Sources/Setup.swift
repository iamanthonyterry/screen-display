import SwiftUI

/// What to settle before the first service. Also under the app menu, to run again.
struct Setup: View {
    @Bindable var model: EngineModel
    @State private var ndiName = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            Form {
                Section("Screen") {
                    Picker("Full-screen picture goes to", selection: $model.outputScreen) {
                        Text("Last display").tag("")
                        ForEach(model.screens, id: \.self) { Text($0).tag($0) }
                        if !model.outputScreen.isEmpty, !model.screens.contains(model.outputScreen) {
                            Text("\(model.outputScreen) (unplugged)").tag(model.outputScreen)
                        }
                    }
                    Toggle("Full screen output", isOn: $model.fullScreen)
                        .disabled(model.screens.count < 2 && !model.fullScreen)
                    Toggle("Test pattern", isOn: Binding(get: { model.show.blank == "test" }, set: { _ in model.toggleBlank("test") }))
                    if model.screens.count < 2 {
                        Text("Plug in a second display to check the picture on it.").foregroundStyle(.secondary)
                    }
                }
                Section("Your organization") {
                    LabeledContent("Logo") {
                        Button(model.show.logo.isEmpty ? "Choose…" : "Change…") { model.chooseLogo() }
                            .accessibilityLabel("Choose the logo picture")
                    }
                    TextField("NDI source name", text: $ndiName, prompt: Text("Screen Display"))
                        .onSubmit(saveName)
                }
            }
            .formStyle(.grouped)
            HStack {
                Button("Open a saved show…") { model.openShow() }
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
            }
            .padding()
        }
        .frame(width: 460, height: 440)
        .onAppear { ndiName = model.options?.ndiName ?? "" }
        // Also when closed with Escape.
        .onDisappear {
            saveName()
            if model.show.blank == "test" { model.toggleBlank("test") }
            UserDefaults.standard.set(true, forKey: "setupDone")
        }
    }

    private func saveName() {
        if ndiName != model.options?.ndiName { model.setOptions { $0.ndiName = ndiName } }
    }
}
