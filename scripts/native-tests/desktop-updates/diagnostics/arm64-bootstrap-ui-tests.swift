import XCTest
import AppKit

// Replays only the bootstrap of the original ProofUITests.testNativeCommands: configuration load,
// bundle-identifier proxy construction and the first authenticated exchange, then the host's finish.
// At each step boundary it appends a fixed stage code and epoch milliseconds to a host-created file
// beside the configuration, so a crash or XCTest exception inside a step still shows which step it
// entered. arm64-bootstrap.mjs retains only fixed fields from stages and failure messages.
@MainActor
final class Arm64BootstrapUITests: XCTestCase {
    private enum ExchangeError: Error { case route, status(Int), body }

    private var stages: FileHandle?

    // Returns false when the stage could not be written; callers stop then, because the host locates
    // failures from these stages and a silent gap would be read as a later step failing.
    private func stage(_ code: String, _ detail: Int? = nil) -> Bool {
        guard let stages else { return false }
        var line = "\(code) \(Int64((Date().timeIntervalSince1970 * 1000).rounded()))"
        if let detail { line += " \(detail)" }
        do {
            try stages.write(contentsOf: Data((line + "\n").utf8))
            try stages.synchronize()
            return true
        } catch {
            return false
        }
    }

    // xcodebuild prints XCTFail messages; the host reads this token when no stage could be written.
    private func fail(_ code: String) {
        XCTFail("bootstrap-failure=\(code)")
    }

    // Exchange errors retain numeric codes only; URLs and error descriptions stay private.
    private func detail(_ error: Error) -> Int {
        if let error = error as? URLError { return error.code.rawValue }
        if let error = error as? ExchangeError, case .status(let status) = error { return status }
        return 0
    }

    func testBootstrap() async throws {
        // As in the original test, the first failure ends the test.
        continueAfterFailure = false
        // Keep the original configuration path as the source of the open; the additional
        // environment value only compares it with the host's independently supplied stage path.
        guard let configPath = ProcessInfo.processInfo.environment["FLUUX_PROOF_CONFIG"] else { return fail("config-env-missing") }
        let createdStagePath = ProcessInfo.processInfo.environment["FLUUX_PROOF_STAGE_FILE"]
        let handle: FileHandle
        do {
            handle = try BootstrapFileAccess.stageHandle(configurationPath: configPath, createdStagePath: createdStagePath)
        } catch let failure as BootstrapFileAccess.Failure {
            return XCTFail(failure.message)
        } catch {
            return fail("stage-file-unavailable")
        }
        stages = handle
        defer { try? handle.close() }
        guard stage("test-entry") else { return fail("stage-write-failed") }

        let data: Data
        do {
            data = try BootstrapFileAccess.configurationBytes(configurationPath: configPath, createdStagePath: createdStagePath)
        } catch let failure as BootstrapFileAccess.Failure {
            return XCTFail(failure.message)
        } catch {
            return fail("config-unreadable")
        }
        let config: [String: String]
        do {
            guard let value = try JSONSerialization.jsonObject(with: data) as? [String: String] else { return fail("config-invalid") }
            config = value
        } catch {
            return fail("config-unreadable")
        }
        guard let endpoint = config["endpoint"], let token = config["token"], let identifier = config["identifier"] else { return fail("config-invalid") }
        guard stage("config-loaded") else { return fail("stage-write-failed") }

        // A Launch Services lookup only reads registration; nothing here launches, activates or queries the app.
        // It runs before proxy-start, so a stall here is never blamed on the original's proxy construction.
        let resolvable = NSWorkspace.shared.urlForApplication(withBundleIdentifier: identifier) != nil
        guard stage("resolution", resolvable ? 1 : 0) else { return fail("stage-write-failed") }
        guard stage("proxy-start") else { return fail("stage-write-failed") }
        let app = XCUIApplication(bundleIdentifier: identifier)
        guard stage("proxy-done") else { return fail("stage-write-failed") }

        func exchange(_ route: String, body: [String: Any]? = nil) async throws -> [String: Any] {
            guard let url = URL(string: endpoint + route) else { throw ExchangeError.route }
            var request = URLRequest(url: url)
            request.timeoutInterval = 30
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
            if let body {
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else { throw ExchangeError.status(status) }
            guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw ExchangeError.body }
            return value
        }

        guard stage("exchange-start") else { return fail("stage-write-failed") }
        var first = true
        // Shorter than the host's 120-second phase limit, so an expired wait still reports its own token.
        let deadline = Date().addingTimeInterval(90)
        while Date() < deadline {
            let command: [String: Any]
            do {
                command = try await exchange("/driver/next")
            } catch {
                _ = stage("exchange-error", detail(error))
                return fail("exchange-failed")
            }
            if first {
                first = false
                guard stage("exchange-done") else { return fail("stage-write-failed") }
            }
            if command["op"] as? String == "idle" { continue }
            guard let id = command["id"] as? Int, command["op"] as? String == "finish" else { return fail("command-invalid") }
            let acknowledgement: [String: Any]
            do {
                acknowledgement = try await exchange("/driver/result", body: ["id": id, "ok": true])
            } catch {
                _ = stage("exchange-error", detail(error))
                return fail("exchange-failed")
            }
            guard acknowledgement["accepted"] as? Bool == true else { return fail("finish-not-accepted") }
            guard stage("finish-acknowledged") else { return fail("stage-write-failed") }
            // The original held its proxy for the whole command loop; this keeps the same lifetime.
            withExtendedLifetime(app) {}
            return
        }
        fail("deadline-expired")
    }
}
