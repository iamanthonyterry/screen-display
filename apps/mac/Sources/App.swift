import SwiftUI

@main
struct ScreenDisplayApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        Window("Screen Display", id: "main") {
            ContentView(model: delegate.model)
                .frame(minWidth: 1000, minHeight: 600)
        }
        .commands {
            CommandGroup(after: .newItem) {
                Button("Open Show…") { delegate.model.openShow() }.keyboardShortcut("o")
                Button("Save Show As…") { delegate.model.saveShow() }.keyboardShortcut("s")
            }
            CommandGroup(after: .appInfo) {
                Button("Check for Updates…") { delegate.updater.check() }
            }
            CommandGroup(after: .appSettings) {
                Button("Set Up Screen Display…") { delegate.model.showSetup = true }
            }
        }
        Window("Show Control", id: ShowControl.id) {
            ShowControl(model: delegate.model)
                .frame(minWidth: 900, minHeight: 760)
        }
        // Tall enough to show the sequencer without scrolling.
        .defaultSize(width: 1100, height: 900)
        Window("Quiz", id: Quiz.id) {
            Quiz(model: delegate.model)
                .frame(minWidth: 820, minHeight: 600)
        }
        .defaultSize(width: 960, height: 760)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = EngineModel()
    private(set) lazy var updater = Updater(model: model)

    func applicationDidFinishLaunching(_ notification: Notification) {
        if ProcessInfo.processInfo.environment["SD_PROOF"] == nil { model.restoreOutputs() }
        Proof.startIfAsked(model)
        _ = updater
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) {
        model.quit()
    }
}
