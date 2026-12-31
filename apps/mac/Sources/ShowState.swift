import Foundation

/// The parts of the engine's show the interface draws, decoded from its JSON.
struct ShowState: Decodable {
    struct Ink: Decodable { var hidden = false }
    struct Box: Decodable {
        var x, y, w, h: Double
        var cg: CGRect { CGRect(x: x, y: y, width: w, height: h) }
    }
    struct Layer: Decodable, Identifiable {
        var id: String
        var name: String
        var type: String
        var mode: String?
        var source: String?
        var color: String?
        var file: String?
        var fit: String?
        var crop: String?
        var rect: Box
        var opacity: Double
        var visible: Bool
        var locked: Bool
        var text: String?
        var size: Double?
        var fill: String?
        var seconds: Bool?
        var hour24: Bool?
        var down: Bool?
        var duration: Int?
        var since: UInt64?
        var held: UInt64?

        /// What a text, clock or timer layer shows, as `layer.update` takes it.
        var content: [String: Any] {
            let all: [String: Any?] = ["type": type, "text": text, "color": color, "size": size, "fill": fill, "seconds": seconds,
                                       "hour24": hour24, "down": down, "duration": duration, "since": since, "held": held]
            return all.compactMapValues { $0 }
        }
    }
    struct Scene: Decodable, Identifiable { var id: String; var name: String; var layers: [Layer] }
    struct Cue: Decodable, Identifiable { var id: String; var name: String; var scene: String; var ms: Int }
    struct Source: Decodable { var id: String; var name: String; var device: String?; var file: String?; var source: String?; var phone: String?; var kind: String }

    var pen = 0
    var size = 1.0
    var customColor = "#ff00ff"
    var areaWidth = "full"
    var areaSide = "left"
    var ink = Ink()
    /// "off", "black", "logo" or "test": what covers the outputs.
    var blank = "off"
    var logo = ""
    var program = ""
    var scenes: [Scene] = []
    var sources: [Source] = []
    var cues: [Cue] = []
    /// The cue last played, empty before the first.
    var cue = ""

    func has(scene: String) -> Bool { scenes.contains { $0.id == scene } }
    /// The cue Go would play.
    var nextCue: Cue? {
        let from = cues.firstIndex { $0.id == cue }.map { $0 + 1 } ?? 0
        return cues.dropFirst(from).first { has(scene: $0.scene) }
    }

    var layers: [Layer] { scenes.first { $0.id == program }?.layers ?? [] }
    /// The video files among the sources the scene on screen draws, as source id to file.
    var playing: [String: String] {
        var files: [String: String] = [:]
        for layer in layers where layer.visible {
            if let source = sources.first(where: { $0.id == layer.source }), let file = source.file { files[source.id] = file }
        }
        return files
    }
    var background: Layer? { layers.first { $0.type == "background" } }
}
