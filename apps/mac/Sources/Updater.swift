// Updates through Sparkle, from the appcast.xml on the latest GitHub release. An update downloads
// on its own and goes in when the app quits.

import Sparkle

@MainActor
final class Updater: NSObject, SPUUpdaterDelegate {
    private let model: EngineModel
    private var controller: SPUStandardUpdaterController!

    init(model: EngineModel) {
        self.model = model
        super.init()
        controller = SPUStandardUpdaterController(
            startingUpdater: ProcessInfo.processInfo.environment["SD_PROOF"] == nil, updaterDelegate: self, userDriverDelegate: nil)
    }

    func check() { controller.checkForUpdates(nil) }

    /// Nothing may come up in the middle of a show: while anything is going out, only a check
    /// someone asks for runs.
    func updater(_ updater: SPUUpdater, mayPerform updateCheck: SPUUpdateCheck) throws {
        guard updateCheck != .updates, model.fullScreen || model.ndi || model.syphon || model.beam?.on == true else { return }
        throw NSError(domain: "ScreenDisplay", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not while a show is on."])
    }
}
