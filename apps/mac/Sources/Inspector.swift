import CoreImage.CIFilterBuiltins
import SwiftUI

struct Inspector: View {
    let model: EngineModel
    @State private var showNotes = false
    @State private var editing: String?
    @State private var showPage = false
    @State private var newPin = ""
    @State private var ndiName = ""
    @AppStorage("inspectorTab") private var tab = "Show"

    var body: some View {
        VStack(spacing: 0) {
            Picker("Section", selection: $tab) {
                ForEach(["Show", "Picture", "Screens", "Beam", "Remote"], id: \.self) { Text($0).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(8)
            Form {
                switch tab {
                case "Picture":
                    background
                    Section("Drawing area") {
                        Picker("Width", selection: command("area.set", "width", model.show.areaWidth)) {
                            Text("Full").tag("full")
                            Text("Half").tag("half")
                            Text("Third").tag("third")
                        }
                        Picker("Side", selection: command("area.set", "side", model.show.areaSide)) {
                            Text("Left").tag("left")
                            Text("Center").tag("center")
                            Text("Right").tag("right")
                        }
                        .disabled(model.show.areaWidth == "full")
                    }
                    layers
                    network
                    video
                case "Screens":
                Section("Output") {
                    Picker("Screen", selection: Binding(get: { model.outputScreen }, set: { model.outputScreen = $0 })) {
                        Text("Last display").tag("")
                        ForEach(model.screens, id: \.self) { Text($0).tag($0) }
                        if !model.outputScreen.isEmpty, !model.screens.contains(model.outputScreen) {
                            Text("\(model.outputScreen) (unplugged)").tag(model.outputScreen)
                        }
                    }
                    LabeledContent("Logo") {
                        Button(model.show.logo.isEmpty ? "Choose…" : "Change…") { model.chooseLogo() }
                            .accessibilityLabel("Choose the logo picture")
                    }
                    Toggle("Test pattern", isOn: Binding(get: { model.show.blank == "test" }, set: { _ in model.toggleBlank("test") }))
                }
                    if let options = model.options {
                        ndi(options)
                        Section("Notices") {
                            Toggle("Show notification text", isOn: Binding(get: { options.notify }, set: { on in model.setOptions { $0.notify = on } }))
                        }
                    }
                case "Beam":
                    BeamControls(model: model)
                case "Remote":
                    remote
                    if let options = model.options {
                        webPage(options)
                    }
                    midi
                    CanopyControls(model: model)
                default:
                    Scenes(model: model)
                    Cues(model: model)
                    Section("Saved show") {
                        HStack {
                            Button("Open…") { model.openShow() }.accessibilityLabel("Open a saved show")
                            Button("Save as…") { model.saveShow() }.accessibilityLabel("Save this show")
                        }
                    }
                }
            }
            .formStyle(.grouped)
        }
        // The move handles' off switch is on the Picture tab.
        .onChange(of: tab) { model.placing = nil }
    }

    private var network: some View {
        Section("NDI on the network") {
            Button(model.lookingForNdi ? "Looking…" : "Look for sources") { model.findNdi() }
                .disabled(model.lookingForNdi)
            ForEach(model.ndiSources, id: \.self) { name in
                LabeledContent(name) {
                    Button("Background") { model.useNdi(name) }.accessibilityLabel("Use \(name) as the background")
                    Button("Box") { model.addNdiBox(name) }.accessibilityLabel("Add \(name) in a box")
                }
            }
        }
    }

    private var video: some View {
        Section("Video") {
            ForEach(model.show.playing.keys.sorted(), id: \.self) { id in
                let name = model.show.sources.first { $0.id == id }?.name ?? "Video"
                LabeledContent(name) {
                    Button("Play or pause \(name)", systemImage: "playpause.fill") { model.videos.playOrPause(id) }.labelStyle(.iconOnly)
                    Button("Restart \(name)", systemImage: "backward.end.fill") { model.videos.restart(id) }.labelStyle(.iconOnly)
                }
            }
            Picker("Sound plays on", selection: Binding(get: { model.soundOutput }, set: { model.soundOutput = $0 })) {
                Text("This Mac's choice").tag("")
                ForEach(model.soundOutputs, id: \.id) { Text($0.name).tag($0.id) }
                if !model.soundOutput.isEmpty, !model.soundOutputs.contains(where: { $0.id == model.soundOutput }) {
                    Text("A device that is unplugged").tag(model.soundOutput)
                }
            }
        }
    }

    private func position(_ layer: ShowState.Layer) -> some View {
        HStack {
            Toggle("Move on canvas", isOn: Binding(get: { model.placing == layer.id }, set: { model.placing = $0 ? layer.id : nil }))
                .toggleStyle(.button)
                .accessibilityLabel("Move \(layer.name) on canvas")
            Menu("Put it…") {
                ForEach(Self.spots, id: \.0) { name, box in Button(name) { model.place(layer.id, box, done: true) } }
            }
            .accessibilityLabel("Put \(layer.name)")
        }
        .disabled(layer.locked)
    }

    private static let spots: [(String, CGRect)] = [
        ("Full screen", CGRect(x: 0, y: 0, width: 1920, height: 1080)),
        ("Middle", CGRect(x: 480, y: 270, width: 960, height: 540)),
        ("Top left", CGRect(x: 48, y: 52, width: 640, height: 360)),
        ("Top right", CGRect(x: 1232, y: 52, width: 640, height: 360)),
        ("Bottom left", CGRect(x: 48, y: 668, width: 640, height: 360)),
        ("Bottom right", CGRect(x: 1232, y: 668, width: 640, height: 360)),
        ("Lower third", CGRect(x: 160, y: 780, width: 1600, height: 200)),
    ]

    private func ndi(_ options: Options) -> some View {
        let base = options.ndiName.isEmpty ? "Screen Display" : options.ndiName
        return Section("NDI") {
            HStack {
                TextField("Name", text: $ndiName, prompt: Text(base)).onSubmit(setNdiName)
                Button("Set", action: setNdiName).accessibilityLabel("Set NDI name")
            }
            Toggle("Clean feed without the drawing", isOn: Binding(get: { options.ndiClean }, set: { on in model.setOptions { $0.ndiClean = on } }))
            LabeledContent("Sources", value: options.ndiClean ? "\(base) Program, \(base) Clean" : "\(base) Program")
        }
        .onAppear { ndiName = options.ndiName }
    }

    /// Empty goes back to "Screen Display".
    private func setNdiName() {
        model.setOptions { $0.ndiName = ndiName }
        ndiName = model.options?.ndiName ?? ""
    }

    private func command(_ name: String, _ key: String, _ value: String) -> Binding<String> {
        Binding(get: { value }, set: { model.send(["c": name, key: $0]) })
    }

    private var background: some View {
        let bg = model.show.background
        let video = model.show.playing[bg?.source ?? ""] != nil
        let ndi = model.show.sources.first { $0.id == bg?.source }?.kind == "ndi"
        let mode = bg?.mode == "live" ? (video ? "video" : ndi ? "ndi" : "camera") : bg?.mode ?? "blank"
        return Section("Background") {
            Picker("Show", selection: Binding(get: { mode }, set: { next in
                switch next {
                case "camera": model.useCamera(model.cameraName)
                case "image": model.choosePictureBackground()
                case "video": model.chooseVideoBackground()
                default: model.useColor("#000000")
                }
            })) {
                Text("Color").tag("blank")
                Text("Picture").tag("image")
                Text("Camera").tag("camera")
                Text("Video").tag("video")
                if mode == "ndi" { Text("NDI").tag("ndi") }
            }
            if mode == "blank" {
                ColorPicker("Color", selection: Binding(get: { Color(hex: bg?.color ?? "#000000") }, set: { model.useColor($0.hex) }),
                            supportsOpacity: false)
            } else {
                if mode == "camera" {
                    Picker("Camera", selection: Binding(get: { model.cameraName }, set: { model.useCamera($0) })) {
                        ForEach(model.cameras, id: \.self) { Text($0).tag($0) }
                    }
                } else if mode == "ndi" {
                    LabeledContent("Source", value: model.show.sources.first { $0.id == bg?.source }?.name ?? "")
                } else if mode == "video" {
                    Button("Choose video…") { model.chooseVideoBackground() }
                } else {
                    Button("Choose picture…") { model.choosePictureBackground() }
                }
                Picker("Fit", selection: command("background.set", "fit", bg?.fit ?? "contain")) {
                    Text("Fit").tag("contain")
                    Text("Fill").tag("cover")
                    Text("Crop").tag("crop")
                    Text("Stretch").tag("fill")
                }
                if bg?.fit == "crop" {
                    Picker("Keep", selection: command("background.set", "crop", bg?.crop ?? "center")) {
                        ForEach(["left", "center", "right", "top", "bottom"], id: \.self) { Text($0.capitalized).tag($0) }
                    }
                }
            }
        }
    }

    private var layers: some View {
        let all = model.show.layers
        return Section("Layers") {
            // Top of the list is the front of the picture.
            ForEach(Array(all.enumerated()).reversed(), id: \.element.id) { index, layer in
                VStack(alignment: .leading) {
                    HStack {
                        // Drag a name onto another layer to take its place; the arrows do the same without a pointer.
                        Group {
                            if layer.type == "background" {
                                Text(layer.name)
                            } else {
                                Label(layer.name, systemImage: "line.3.horizontal").labelStyle(.titleAndIcon)
                                    .draggable(layer.id)
                            }
                        }
                        .lineLimit(1)
                        Spacer()
                        toggle(layer, "visible", layer.visible, "eye", "eye.slash", "Show \(layer.name)")
                        toggle(layer, "locked", layer.locked, "lock", "lock.open", "Lock \(layer.name)")
                        if layer.type != "background" {
                            Button("Move \(layer.name) forward", systemImage: "chevron.up") {
                                model.send(["c": "layer.move", "id": layer.id, "index": index + 1])
                            }
                            .disabled(index == all.count - 1)
                            Button("Move \(layer.name) back", systemImage: "chevron.down") {
                                model.send(["c": "layer.move", "id": layer.id, "index": index - 1])
                            }
                            .disabled(index <= 1)
                        }
                        if layer.type == "image" || layer.type == "beamJoin" {
                            Button("Remove \(layer.name)", systemImage: "trash") {
                                model.send(["c": "layer.remove", "id": layer.id])
                            }
                            .disabled(layer.locked)
                        }
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderless)
                    Slider(value: Binding(get: { layer.opacity }, set: { model.send(["c": "layer.update", "id": layer.id, "opacity": $0]) }),
                           in: 0...1) { Text("\(layer.name) opacity") }
                        .labelsHidden()
                        .disabled(layer.locked)
                    if !["background", "ink"].contains(layer.type) {
                        position(layer)
                    }
                    if ["text", "clock", "timer"].contains(layer.type) {
                        // A button, since a DisclosureGroup ignores VoiceOver's press here.
                        Button(editing == layer.id ? "Done with \(layer.name)" : "Edit \(layer.name)") {
                            editing = editing == layer.id ? nil : layer.id
                        }
                        if editing == layer.id { LayerEditor(model: model, layer: layer).id(layer.id) }
                    }
                }
                .dropDestination(for: String.self) { ids, _ in
                    // The background stays at the bottom.
                    guard let id = ids.first, id != layer.id, all.contains(where: { $0.id == id }) else { return false }
                    model.send(["c": "layer.move", "id": id, "index": max(index, 1)])
                    return true
                }
            }
            Button("Add picture…", systemImage: "plus") { model.addPictureLayer() }
            Menu("Add camera box", systemImage: "video") {
                ForEach(model.cameras, id: \.self) { name in Button(name) { model.addCameraBox(name) } }
            }
            .disabled(model.cameras.isEmpty)
            Button("Add video…", systemImage: "film") { model.addVideoLayer() }
            HStack {
                Button("Add text") { model.addWords("text") }
                Button("Add clock") { model.addWords("clock") }
                Button("Add timer") { model.addWords("timer") }
            }
        }
    }

    @ViewBuilder private var midi: some View {
        if let midi = model.midi {
            Section("MIDI") {
                Picker("Input", selection: Binding(get: { midi.input }, set: { model.midiSelect($0) })) {
                    Text("All inputs").tag("")
                    ForEach(midi.inputs, id: \.self) { Text($0).tag($0) }
                    if !midi.input.isEmpty, !midi.inputs.contains(midi.input) {
                        Text("\(midi.input) (not found, using all)").tag(midi.input)
                    }
                }
                LabeledContent("Last note", value: noteName(midi.lastNote))
                if !midi.error.isEmpty {
                    Text(midi.error).foregroundStyle(.red)
                }
                Toggle("Show notes", isOn: $showNotes)
                if showNotes {
                    ForEach(midi.actions, id: \.id) { action in
                        HStack {
                            Text(action.label)
                            Spacer()
                            Text(noteName(action.note)).foregroundStyle(.secondary).monospacedDigit()
                            let learning = midi.learning == action.id
                            Button(learning ? "Play a note…" : "Learn") { model.midiLearn(learning ? "" : action.id) }
                                .accessibilityLabel(learning ? "Stop learning \(action.label)" : "Learn \(action.label)")
                            Button("Unassign \(action.label)", systemImage: "xmark") { model.midiUnbind(action.id) }
                                .labelStyle(.iconOnly)
                                .disabled(action.note == nil)
                        }
                        .buttonStyle(.borderless)
                    }
                }
            }
        }
    }

    @ViewBuilder private var remote: some View {
        if let remote = model.remote {
            Section("Web remote") {
                Toggle("Draw from a phone or iPad", isOn: Binding(get: { remote.on }, set: { model.setRemote($0) }))
                if !remote.error.isEmpty {
                    Text(remote.error).foregroundStyle(.red)
                }
                if remote.on, let url = remote.urls.first {
                    if let code = qrCode(url) {
                        Image(nsImage: code).interpolation(.none).resizable().frame(width: 140, height: 140)
                            .frame(maxWidth: .infinity)
                            .accessibilityLabel("QR code for \(url)")
                    }
                    ForEach(remote.urls, id: \.self) { Text($0).textSelection(.enabled) }
                    LabeledContent("PIN", value: remote.pin.isEmpty ? "the one set before" : remote.pin)
                    Button("New PIN") { model.setRemotePin("") }
                    HStack {
                        TextField("Set PIN", text: $newPin, prompt: Text("4 to 8 digits")).onSubmit(setPin)
                        Button("Set", action: setPin).disabled(newPin.isEmpty)
                    }
                    LabeledContent("Connected", value: "\(remote.viewers)")
                } else if remote.on, remote.error.isEmpty {
                    Text("Not on a network.")
                }
            }
        }
    }

    private func setPin() {
        model.setRemotePin(newPin)
        newPin = ""
    }

    private static let webTools = [("custom", "Custom color"), ("size", "Size"), ("undo", "Undo"), ("clear", "Clear"),
                                   ("hide", "Hide / show drawing"), ("penOnly", "Pencil only"), ("fullscreen", "Fullscreen"),
                                   ("hideBar", "Hide toolbar")]

    private func webPage(_ options: Options) -> some View {
        Section("Web page", isExpanded: $showPage) {
            TextField("Port", value: Binding(get: { Int(options.port) }, set: { port in
                if let port = UInt16(exactly: port) { model.setOptions { $0.port = port } }
            }), format: .number.grouping(.never))
            Picker("Notes side", selection: Binding(get: { options.notesSide }, set: { side in model.setOptions { $0.notesSide = side } })) {
                ForEach(["right", "left", "top", "bottom"], id: \.self) { Text($0.capitalized).tag($0) }
            }
            Text("Pens on the page").font(.headline)
            ForEach(EngineModel.pens.indices, id: \.self) { index in
                let pen = UInt32(index)
                Toggle(EngineModel.pens[index], isOn: Binding(get: { options.webPens.contains(pen) }, set: { on in
                    model.setOptions { $0.webPens = on ? $0.webPens + [pen] : $0.webPens.filter { $0 != pen } }
                }))
                .disabled(options.webPens == [pen])
            }
            Text("Tools on the page").font(.headline)
            ForEach(Self.webTools, id: \.0) { id, label in
                Toggle(label, isOn: Binding(get: { options.webTools.contains(id) }, set: { on in
                    model.setOptions { $0.webTools = on ? $0.webTools + [id] : $0.webTools.filter { $0 != id } }
                }))
            }
        }
    }

    private func qrCode(_ text: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        guard let output = filter.outputImage else { return nil }
        let representation = NSCIImageRep(ciImage: output)
        let image = NSImage(size: representation.size)
        image.addRepresentation(representation)
        return image
    }

    /// As 1.x writes it: C4 (60).
    private func noteName(_ note: UInt8?) -> String {
        guard let note else { return "none" }
        let names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
        return "\(names[Int(note) % 12])\(Int(note) / 12 - 1) (\(note))"
    }

    private func toggle(_ layer: ShowState.Layer, _ key: String, _ on: Bool, _ onImage: String, _ offImage: String,
                        _ label: String) -> some View {
        Button(label, systemImage: on ? onImage : offImage) { model.send(["c": "layer.update", "id": layer.id, key: !on]) }
            .accessibilityValue(on ? "On" : "Off")
    }
}

extension Color {
    init(hex: String) {
        let value = UInt32(hex.dropFirst(), radix: 16) ?? 0
        self.init(.sRGB, red: Double(value >> 16 & 255) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255)
    }

    var hex: String {
        guard let c = NSColor(self).usingColorSpace(.sRGB) else { return "#000000" }
        let byte = { (v: CGFloat) in Int((min(max(v, 0), 1) * 255).rounded()) }
        return String(format: "#%02x%02x%02x", byte(c.redComponent), byte(c.greenComponent), byte(c.blueComponent))
    }
}
