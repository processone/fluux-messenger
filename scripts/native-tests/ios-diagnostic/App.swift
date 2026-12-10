import UIKit

// FLM-31: isolated native runtime for the production export helper; no account or signing.
@main final class App: UIResponder, UIApplicationDelegate {}

final class DiagnosticSceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = DiagnosticController()
        self.window = window
        window.makeKeyAndVisible()
    }
}

final class DiagnosticController: UIViewController {
    let status = UILabel()
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let button = UIButton(type: .system)
        button.setTitle("Exporter le diagnostic", for: .normal)
        button.addTarget(self, action: #selector(export), for: .touchUpInside)
        let label = UILabel(); label.text = "Fluux · Test isolé du partage natif"
        status.text = "Prêt"; status.accessibilityIdentifier = "status"
        let stack = UIStackView(arrangedSubviews: [label, button, status])
        stack.axis = .vertical; stack.spacing = 20; stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([stack.centerXAnchor.constraint(equalTo: view.centerXAnchor), stack.centerYAnchor.constraint(equalTo: view.centerYAnchor)])
        NotificationDiagnosticShare.clear()
    }
    @objc func export() {
        do {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("diagnostic-fixture")
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            let store = try NotificationDiagnostic(root: root)
            try store.reset(active: true)
            let record = PreviewTrace.recorder(root: root)
            record(.received, nil); record(.nothingNew, 712)
            let data = try store.export()
            let entries = try JSONDecoder().decode([NotificationDiagnostic.Entry].self, from: data)
            precondition(entries.count == 2 && entries[0].correlation == entries[1].correlation)
            precondition(entries[0].version.contains(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as! String))
            let directory = NotificationDiagnosticShare.directory
            let copy = directory.appendingPathComponent("fluux-notification-diagnostic.json")
            var copyWasCreated = false
            try NotificationDiagnosticShare.present(data: data, from: self) {
                guard copyWasCreated else {
                    self.status.text = "Copie jamais créée"
                    return
                }
                self.status.text = FileManager.default.fileExists(atPath: directory.path) ? "Fichier restant" : "Copie supprimée"
            }
            copyWasCreated = FileManager.default.fileExists(atPath: copy.path)
        } catch { status.text = "Échec" }
    }
}
