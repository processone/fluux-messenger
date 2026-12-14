import Foundation
import Darwin

// Intent: the design review requires real file errors from the same operations/formatter as XCTest,
// including a denied open and a mismatch that cannot redirect the original open.
@main
struct FileAccessRegression {
    enum CheckFailure: Error { case assertion, prerequisite, deniedOpenUnavailable }

    static func require(_ condition: Bool) throws {
        if !condition { throw CheckFailure.assertion }
    }

    static func main() {
        do {
            guard CommandLine.arguments.count == 2, geteuid() != 0 else { throw CheckFailure.prerequisite }
            let root = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
            let attributes = try FileManager.default.attributesOfItem(atPath: root.path)
            try require((attributes[.type] as? FileAttributeType) == .typeDirectory)
            try require((attributes[.ownerAccountID] as? NSNumber)?.uint32Value == geteuid())
            try require(((attributes[.posixPermissions] as? NSNumber)?.intValue ?? 0) & 0o777 == 0o700)
            guard let injectedConfig = ProcessInfo.processInfo.environment["FLUUX_PROOF_CONFIG"],
                  let createdStage = ProcessInfo.processInfo.environment["FLUUX_PROOF_STAGE_FILE"],
                  injectedConfig.hasPrefix(root.path + "/"), createdStage.hasPrefix(root.path + "/") else {
                throw CheckFailure.prerequisite
            }
            let actualCreatedStage = root.appendingPathComponent("host-created.stages").path
            try require(try Data(contentsOf: URL(fileURLWithPath: actualCreatedStage)) == Data("alternate-file-canary".utf8))
            var observations = [[String: String]]()

            func configuration(_ name: String) -> String { root.appendingPathComponent(name).path }
            func create(_ path: String, _ bytes: Data, _ mode: Int) throws {
                try require(!FileManager.default.fileExists(atPath: path))
                try require(FileManager.default.createFile(atPath: path, contents: bytes, attributes: [.posixPermissions: mode]))
            }
            func observedFailure(_ body: () throws -> Void) throws -> BootstrapFileAccess.Failure {
                do { try body() }
                catch let failure as BootstrapFileAccess.Failure { return failure }
                catch { throw CheckFailure.assertion }
                throw CheckFailure.assertion
            }
            func nativeFailure(_ body: () throws -> Void) throws -> NSError {
                do { try body() }
                catch { return error as NSError }
                throw CheckFailure.deniedOpenUnavailable
            }
            func check(_ name: String, _ config: String, _ expectedStage: String?, _ operation: String,
                       _ metadata: String, _ matches: String) throws {
                // Independent Foundation attempts own the expected domains and codes, not the formatter.
                let original = try nativeFailure {
                    if operation == "stage-open" {
                        let handle = try FileHandle(forWritingTo: URL(fileURLWithPath: config + ".stages"))
                        try handle.close()
                    } else { _ = try Data(contentsOf: URL(fileURLWithPath: config)) }
                }
                let failure = try observedFailure {
                    if operation == "stage-open" {
                        let handle = try BootstrapFileAccess.stageHandle(configurationPath: config, createdStagePath: expectedStage)
                        try handle.close()
                    } else { _ = try BootstrapFileAccess.configurationBytes(configurationPath: config, createdStagePath: expectedStage) }
                }
                try require(failure.operation == operation && failure.fields.count == 10)
                try require(failure.fields[2] == String(original.code))
                if original.domain == NSPOSIXErrorDomain { try require(failure.fields[1] == "posix") }
                else if original.domain == NSCocoaErrorDomain { try require(failure.fields[1] == "cocoa") }
                else { throw CheckFailure.prerequisite }
                if let underlying = original.userInfo[NSUnderlyingErrorKey] as? NSError {
                    switch underlying.domain {
                    case NSPOSIXErrorDomain: try require(failure.fields[3] == "posix")
                    case NSCocoaErrorDomain: try require(failure.fields[3] == "cocoa")
                    default: try require(failure.fields[3] == "other")
                    }
                    try require(failure.fields[4] == String(underlying.code))
                } else { try require(failure.fields[3] == "none" && failure.fields[4] == "unknown") }
                try require(failure.fields[5] == metadata && failure.fields[9] == matches)
                let expectedMetadata = metadata == "readable" ? ["yes", "yes", "yes"] : ["unknown", "unknown", "unknown"]
                try require(Array(failure.fields[6...8]) == expectedMetadata)
                for canary in [root.path, "private-path-canary", "private-token-canary"] {
                    try require(!failure.message.contains(canary))
                }
                observations.append(["name": name, "message": failure.message])
            }

            let missing = configuration("private-path-canary-missing")
            try check("missing-stage", missing, missing + ".stages", "stage-open", "unavailable", "yes")
            let denied = configuration("private-path-canary-denied")
            try create(denied + ".stages", Data("private-token-canary".utf8), 0o400)
            try check("denied-stage", denied, denied + ".stages", "stage-open", "readable", "yes")
            try check("missing-config", missing, missing + ".stages", "config-read", "unavailable", "yes")
            try create(denied, Data("private-token-canary".utf8), 0o000)
            try check("denied-config", denied, denied + ".stages", "config-read", "readable", "yes")
            try check("mismatch-stage", injectedConfig, createdStage, "stage-open", "unavailable", "no")
            try require(try Data(contentsOf: URL(fileURLWithPath: actualCreatedStage)) == Data("alternate-file-canary".utf8))

            let success = configuration("successful-config")
            try create(success + ".stages", Data("unchanged-stage".utf8), 0o600)
            let handle = try BootstrapFileAccess.stageHandle(configurationPath: success, createdStagePath: success + ".stages")
            try handle.close()
            try require(try Data(contentsOf: URL(fileURLWithPath: success + ".stages")) == Data("unchanged-stage".utf8))
            let bytes = Data("not JSON: private-token-canary".utf8)
            try create(success, bytes, 0o600)
            try require(try BootstrapFileAccess.configurationBytes(configurationPath: success, createdStagePath: success + ".stages") == bytes)

            // Adversarial NSError inputs own formatter bounds/privacy, not native failure provenance.
            for code in [-100_000, 100_000] {
                let underlying = NSError(domain: "private-domain-canary", code: code, userInfo: [NSFilePathErrorKey: root.path])
                let hostile = NSError(domain: "private-domain-canary", code: code, userInfo: [NSLocalizedDescriptionKey: "private-token-canary", NSUnderlyingErrorKey: underlying])
                let bounded = BootstrapFileAccess.Failure(operation: "stage-open", path: missing, createdStagePath: nil, error: hostile)
                try require(bounded.fields[1] == "other" && bounded.fields[2] == "unknown" && bounded.fields[9] == "unknown")
                try require(bounded.fields[3] == "other" && bounded.fields[4] == "unknown")
                for canary in [root.path, "private-domain-canary", "private-token-canary"] { try require(!bounded.message.contains(canary)) }
            }
            for code in [-99_999, 99_999] {
                let boundary = BootstrapFileAccess.Failure(operation: "stage-open", path: missing, createdStagePath: nil, error: NSError(domain: NSPOSIXErrorDomain, code: code, userInfo: nil))
                try require(boundary.fields[2] == String(code))
            }
            let result: [String: Any] = ["complete": true, "observations": observations,
                                       "checks": ["successful-stage-without-truncation", "successful-config-without-decoding", "formatter-bounds-and-canaries"]]
            let output = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
            FileHandle.standardOutput.write(output)
        } catch {
            let gap: String
            if let failure = error as? CheckFailure {
                switch failure {
                case .assertion: gap = "file-access-regression-failed"
                case .prerequisite: gap = "native-prerequisite-unavailable"
                case .deniedOpenUnavailable: gap = "denied-open-not-reproducible"
                }
            } else { gap = "native-fixture-operation-failed" }
            FileHandle.standardOutput.write(Data("{\"complete\":false,\"gap\":\"\(gap)\"}".utf8))
            exit(1)
        }
    }
}
