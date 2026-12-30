import Foundation

/// The parts of the engine's show the interface draws, decoded from its JSON.
struct ShowState: Decodable {
    struct Ink: Decodable { var hidden = false }
    struct Layer: Decodable, Identifiable {
        var id: String
        var name: String
        var type: String
        var mode: String?
        var color: String?
        var file: String?
        var fit: String?
        var crop: String?
        var opacity: Double
        var visible: Bool
        var locked: Bool
    }
    struct Scene: Decodable { var id: String; var layers: [Layer] }
    struct Source: Decodable { var id: String; var device: String? }

    var pen = 0
    var size = 1.0
    var customColor = "#ff00ff"
    var areaWidth = "full"
    var areaSide = "left"
    var ink = Ink()
    var program = ""
    var scenes: [Scene] = []
    var sources: [Source] = []

    var layers: [Layer] { scenes.first { $0.id == program }?.layers ?? [] }
    var background: Layer? { layers.first { $0.type == "background" } }
}
