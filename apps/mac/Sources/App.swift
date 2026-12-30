import SwiftUI

@main
struct ScreenDisplayApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        Window("Screen Display", id: "main") {
            ContentView(model: delegate.model)
                .frame(minWidth: 1000, minHeight: 600)
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = EngineModel()

    func applicationDidFinishLaunching(_ notification: Notification) {
        Proof.startIfAsked(model)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        model.quit()
    }
}
