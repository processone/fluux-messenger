import Cocoa

@main
final class ProofDriver: NSObject, NSApplicationDelegate {
    private var window: NSWindow?
    func applicationDidFinishLaunching(_ notification: Notification) {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Disposable updater proof driver"
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
    }
}
