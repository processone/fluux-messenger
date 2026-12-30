import XCTest
import AppKit
import CoreGraphics

@MainActor
final class ProofUITests: XCTestCase {
    enum DriverError: Error { case invalidConfiguration, invalidCommand, appOutsideFixture, missingElement, expired }

    private func element(_ app: XCUIApplication, role: String, name: String) throws -> XCUIElement {
        switch role {
        case "button": return app.buttons[name].firstMatch
        case "menuitem": return app.menuItems[name].firstMatch
        case "text": return app.staticTexts[name].firstMatch
        case "progress":
            let matches = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", "([0-9]{1,2}|100)%"))
            return matches.allElementsBoundByIndex.first(where: { $0.isHittable }) ?? matches.firstMatch
        case "field": return app.textFields[name].firstMatch
        case "password": return app.secureTextFields[name].firstMatch
        case "select": return app.popUpButtons[name].firstMatch
        case "checkbox": return app.checkBoxes.matching(identifier: name).firstMatch
        default: throw DriverError.invalidCommand
        }
    }

    private func running(_ identifier: String, bundle: URL) throws -> NSRunningApplication? {
        let applications = NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
        guard applications.allSatisfy({ $0.bundleURL?.standardizedFileURL == bundle.standardizedFileURL }), applications.count <= 1 else {
            throw DriverError.appOutsideFixture
        }
        return applications.first
    }

    func testNativeCommands() async throws {
        continueAfterFailure = false
        let config: [String: String]
        do {
            config = try proofConfiguration(ProcessInfo.processInfo.environment["FLUUX_PROOF_CONFIG_JSON"])
        } catch {
            XCTFail("proof-driver-failure=config-invalid")
            return
        }
        guard let endpoint = config["endpoint"], let token = config["token"], let identifier = config["identifier"],
              let bundlePath = config["bundle"], let evidence = config["evidence"] else {
            XCTFail("proof-driver-failure=config-invalid")
            return
        }
        let bundle = URL(fileURLWithPath: bundlePath)
        let app = XCUIApplication(bundleIdentifier: identifier)
        let deadline = Date().addingTimeInterval(1200)

        func exchange(_ route: String, body: [String: Any]? = nil) async throws -> [String: Any] {
            guard let url = URL(string: endpoint + route) else { throw DriverError.invalidConfiguration }
            var request = URLRequest(url: url)
            request.timeoutInterval = 30
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            if let body {
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            let (data, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw DriverError.invalidCommand }
            return value
        }

        while Date() < deadline {
            let command: [String: Any]
            do {
                command = try await exchange("/driver/next")
            } catch {
                XCTFail("proof-driver-failure=exchange-failed")
                return
            }
            if command["op"] as? String == "idle" { continue }
            guard let id = command["id"] as? Int, let op = command["op"] as? String else { throw DriverError.invalidCommand }
            if op == "finish" {
                let acknowledgement = try await exchange("/driver/result", body: ["id": id, "ok": true])
                XCTAssertEqual(acknowledgement["accepted"] as? Bool, true)
                return
            }
            var result: [String: Any] = ["id": id]
            do {
                let current = try running(identifier, bundle: bundle)
                switch op {
                case "launch":
                    guard current == nil else { throw DriverError.invalidCommand }
                    let configuration = NSWorkspace.OpenConfiguration()
                    configuration.activates = true
                    configuration.createsNewApplicationInstance = true
                    let launched = try await NSWorkspace.shared.openApplication(at: bundle, configuration: configuration)
                    guard launched.bundleURL?.standardizedFileURL == bundle.standardizedFileURL,
                          try running(identifier, bundle: bundle) != nil else { throw DriverError.appOutsideFixture }
                case "state":
                    result["running"] = current != nil
                    if let current {
                        result["pid"] = Int(current.processIdentifier)
                        if command["diagnostics"] as? Bool == true {
                            result["foreground"] = current.isActive
                            result["windowCount"] = app.windows.count
                            result["webViewCount"] = app.webViews.count
                            result["textFieldCount"] = app.textFields.count
                            result["secureTextFieldCount"] = app.secureTextFields.count
                            result["buttonCount"] = app.buttons.count
                        }
                    }
                case "activate":
                    guard current != nil else { throw DriverError.missingElement }
                    // activate() can launch an absent app, which would conceal a failed updater restart.
                    app.activate()
                case "terminate":
                    if current != nil { app.terminate() }
                case "screenshot", "capture":
                    guard current != nil, let filename = command["filename"] as? String,
                          filename.range(of: "^[a-z0-9-]+\\.png$", options: .regularExpression) != nil else { throw DriverError.invalidCommand }
                    app.activate()
                    guard let current,
                          let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { throw DriverError.missingElement }
                    let windows = rows.filter { ($0[kCGWindowOwnerPID as String] as? Int32) == current.processIdentifier && ($0[kCGWindowLayer as String] as? Int) == 0 }
                    guard windows.count == 1, let number = windows[0][kCGWindowNumber as String] as? Int,
                          let captures = config["captures"] else { throw DriverError.missingElement }
                    let destination = URL(fileURLWithPath: captures).appendingPathComponent(filename)
                    let capture = Process()
                    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
                    capture.arguments = ["-x", "-o", "-l", String(number), destination.path]
                    try capture.run(); capture.waitUntilExit()
                    guard capture.terminationStatus == 0,
                          try running(identifier, bundle: bundle)?.processIdentifier == current.processIdentifier,
                          let captured = CGWindowListCopyWindowInfo(.optionIncludingWindow, CGWindowID(number)) as? [[String: Any]],
                          captured.count == 1,
                          (captured[0][kCGWindowOwnerPID as String] as? Int32) == current.processIdentifier else { throw DriverError.appOutsideFixture }
                    if op == "screenshot" {
                        try Data(contentsOf: destination).write(to: URL(fileURLWithPath: evidence).appendingPathComponent(filename), options: .atomic)
                        try FileManager.default.removeItem(at: destination)
                    }
                    result["filename"] = filename
                case "press":
                    guard current != nil, let key = command["key"] as? String else { throw DriverError.invalidCommand }
                    switch key {
                    case "enter": app.typeKey(.return, modifierFlags: [])
                    case "escape": app.typeKey(.escape, modifierFlags: [])
                    case "tab": app.typeKey(.tab, modifierFlags: [])
                    case "quit": app.typeKey("q", modifierFlags: .command)
                    default: throw DriverError.invalidCommand
                    }
                case "query", "click", "fill", "select":
                    guard current != nil, let name = command["name"] as? String, let role = command["role"] as? String else { throw DriverError.invalidCommand }
                    let target = try element(app, role: role, name: name)
                    if op == "query" {
                        result["exists"] = target.exists && (role != "progress" || target.isHittable)
                        if role == "text" { result["count"] = app.staticTexts.matching(NSPredicate(format: "label == %@", name)).count }
                        if target.exists {
                            result["enabled"] = target.isEnabled
                            result["label"] = target.label
                            if role == "checkbox" { result["checked"] = String(describing: target.value ?? "") == "1" }
                            if role != "password", let value = target.value { result["value"] = String(describing: value) }
                        }
                    } else {
                        guard target.exists, target.isEnabled else { throw DriverError.missingElement }
                        target.click()
                        if op == "fill" {
                            guard let text = command["text"] as? String else { throw DriverError.invalidCommand }
                            app.typeKey("a", modifierFlags: .command)
                            if role == "password" {
                                // Clipboard paste keeps XCTest's input transcript from recording the fixture password.
                                NSPasteboard.general.clearContents()
                                guard NSPasteboard.general.setString(text, forType: .string) else { throw DriverError.invalidCommand }
                                app.typeKey("v", modifierFlags: .command)
                                NSPasteboard.general.clearContents()
                            } else { target.typeText(text) }
                        } else if op == "select" {
                            guard role == "select", let text = command["text"] as? String, let first = text.first else { throw DriverError.invalidCommand }
                            app.typeKey(XCUIKeyboardKey(rawValue: String(first).lowercased()), modifierFlags: [])
                            app.typeKey(.return, modifierFlags: [])
                        }
                    }
                default: throw DriverError.invalidCommand
                }
                result["ok"] = true
            } catch {
                result["ok"] = false
                result["error"] = String(describing: error)
            }
            _ = try await exchange("/driver/result", body: result)
        }
        throw DriverError.expired
    }
}
