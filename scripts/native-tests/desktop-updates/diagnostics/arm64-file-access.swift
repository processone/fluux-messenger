import Foundation
import Darwin

// Shared by the real XCTest and the unsigned file regression executable: no copied error writer.
enum BootstrapFileAccess {
    struct Failure: Error {
        let operation: String
        let fields: [String]

        var message: String {
            let token = operation == "stage-open" ? "stage-file-unavailable" : "config-unreadable"
            return "bootstrap-failure=\(token) bootstrap-access=\(fields.joined(separator: ","))"
        }

        init(operation: String, path: String, createdStagePath: String?, error: Error) {
            func domain(_ error: NSError?) -> String {
                guard let error else { return "none" }
                switch error.domain {
                case NSPOSIXErrorDomain: return "posix"
                case NSCocoaErrorDomain: return "cocoa"
                default: return "other"
                }
            }
            func number(_ error: NSError?) -> String {
                guard let error, (-99_999...99_999).contains(error.code) else { return "unknown" }
                return String(error.code)
            }
            let failure = error as NSError
            let underlying = failure.userInfo[NSUnderlyingErrorKey] as? NSError
            let attributes = try? FileManager.default.attributesOfItem(atPath: path)
            var owner = "unknown", privateMode = "unknown", regular = "unknown", pathMatches = "unknown"
            if let uid = attributes?[.ownerAccountID] as? NSNumber {
                owner = uid.uint32Value == geteuid() ? "yes" : "no"
            }
            if let mode = attributes?[.posixPermissions] as? NSNumber {
                privateMode = (mode.intValue & 0o077) == 0 ? "yes" : "no"
            }
            if let kind = attributes?[.type] as? FileAttributeType {
                regular = kind == .typeRegular ? "yes" : "no"
            }
            if let expectedStage = createdStagePath, expectedStage.hasSuffix(".stages") {
                let expected = operation == "stage-open" ? expectedStage : String(expectedStage.dropLast(7))
                pathMatches = path == expected ? "yes" : "no"
            }
            self.operation = operation
            fields = [operation, domain(failure), number(failure), domain(underlying), number(underlying),
                      attributes == nil ? "unavailable" : "readable", owner, privateMode, regular, pathMatches]
        }
    }

    // The host's actual stage path is evidence only; never redirect an open to it.
    static func stageHandle(configurationPath: String, createdStagePath: String?) throws -> FileHandle {
        let path = configurationPath + ".stages"
        do { return try FileHandle(forWritingTo: URL(fileURLWithPath: path)) }
        catch { throw Failure(operation: "stage-open", path: path, createdStagePath: createdStagePath, error: error) }
    }

    static func configurationBytes(configurationPath: String, createdStagePath: String?) throws -> Data {
        do { return try Data(contentsOf: URL(fileURLWithPath: configurationPath)) }
        catch { throw Failure(operation: "config-read", path: configurationPath, createdStagePath: createdStagePath, error: error) }
    }
}
