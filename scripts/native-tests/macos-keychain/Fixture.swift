// FLM-66: explicit scratch keychains only. The approved fixture creates an
// equivalent combined item trusting both test apps, as Always Allow would.
import Foundation
import Security

func die(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!); exit(2)
}
func check(_ status: OSStatus) {
    guard status == errSecSuccess else { die("fixture status: \(status)") }
}
let args = CommandLine.arguments
let env = ProcessInfo.processInfo.environment
guard let home = env["HOME"], args.count >= 4,
      FileManager.default.fileExists(atPath: home + "/.fluux-keychain-test-home") else { die("scratch HOME required") }
let root = URL(fileURLWithPath: home).resolvingSymlinksInPath().path
for path in [args[2], args[3]] {
    let parent = URL(fileURLWithPath: path).deletingLastPathComponent().resolvingSymlinksInPath().path
    guard parent == root else { die("scratch paths required") }
}
check(SecKeychainSetUserInteractionAllowed(false))
let password = try String(contentsOfFile: args[3], encoding: .utf8)
var keychain: SecKeychain?
if args[1] == "lock" || args[1] == "unlock" {
    let path = URL(fileURLWithPath: args[2])
    guard path.lastPathComponent == "rotation.keychain-db",
          path.resolvingSymlinksInPath().deletingLastPathComponent().path == root else { die("rotation fixture required") }
    check(SecKeychainOpen(args[2], &keychain))
    guard let scratch = keychain else { die("missing keychain") }
    if args[1] == "lock" {
        check(SecKeychainLock(scratch))
    } else {
        check(SecKeychainUnlock(scratch, UInt32(password.utf8.count), password, true))
    }
    exit(0)
}
check(SecKeychainCreate(args[2], UInt32(password.utf8.count), password, false, nil, &keychain))
if args[1] == "approved" || args[1] == "pending-approved" || args[1] == "prompt-approved" || args[1] == "legacy-approved" || args[1].hasPrefix("partial-") {
    guard args.count == 6 else { die("two test identities required") }
    let service = "com.processone.fluux"
    let items: [(String, Data)]
    if args[1] == "approved" || args[1] == "pending-approved" || args[1] == "prompt-approved" {
        let combined = ("secrets-v1", try Data(contentsOf: URL(fileURLWithPath: home + "/approved-item.json")))
        // Saving must not wait on a sibling's prompt: both native items need
        // equivalent Always Allow access for the two disposable identities.
        items = args[1] != "approved"
            ? [combined, ("secrets-fresh-v1", Data(#"{"version":1,"items":{}}"#.utf8))]
            : [combined]
    } else {
        items = [
            ("last_user", Data("alice@example.com".utf8)),
            ("alice@example.com", Data(#"{"jid":"alice@example.com","password":"test-password","server":null}"#.utf8)),
            ("openpgp_passphrase:alice@example.com", Data("dGVzdC1wYXNz".utf8)),
            ("mcp-token", Data("test-token".utf8))].map { account, data in
                if args[1] == "partial-backup-mcp" && account == "mcp-token" {
                    return ("identity-migration-backup:" + account, data)
                }
                if args[1] == "partial-recovery-pgp" && account == "openpgp_passphrase:alice@example.com" {
                    return ("keychain-recovery:\(account.utf8.count):\(account):fixture", data)
                }
                return (account, data)
            }
    }
    var trusted: [SecTrustedApplication] = []
    for path in [args[4], args[5]] {
        var app: SecTrustedApplication?
        check(SecTrustedApplicationCreateFromPath(path, &app)); trusted.append(app!)
    }
    var access: SecAccess?
    // Real-prompt qualification trusts only the writer; the reader must ask.
    let itemTrust = args[1] == "prompt-approved" ? [trusted[0]] : trusted
    check(SecAccessCreate(service as CFString, itemTrust as CFArray, &access))
    // FLM-86: only one old item's ACL excludes the reader. These are real
    // disposable-keychain access failures, with dialogs disabled throughout.
    let pgpAccount = "openpgp_passphrase:alice@example.com"
    let blocked = ["partial-login": "alice@example.com",
                   "partial-pgp": pgpAccount,
                   "partial-mcp": "mcp-token",
                   "partial-backup-mcp": "identity-migration-backup:mcp-token",
                   "partial-recovery-pgp": "keychain-recovery:\(pgpAccount.utf8.count):\(pgpAccount):fixture"][args[1]]
    for (account, original) in items {
    var itemAccess = access
    if account == blocked {
        check(SecAccessCreate(service as CFString, [trusted[0]] as CFArray, &itemAccess))
    }
    let data = args[1] == "partial-invalid" && account == "mcp-token" ? Data([0xff]) : original
    let status = service.withCString { s in account.withCString { a in
        var attributes = [
            SecKeychainAttribute(tag: SecItemAttr.serviceItemAttr.rawValue, length: UInt32(service.utf8.count), data: UnsafeMutableRawPointer(mutating: s)),
            SecKeychainAttribute(tag: SecItemAttr.accountItemAttr.rawValue, length: UInt32(account.utf8.count), data: UnsafeMutableRawPointer(mutating: a))]
        return attributes.withUnsafeMutableBufferPointer { buffer in
            var list = SecKeychainAttributeList(count: UInt32(buffer.count), attr: buffer.baseAddress)
            return data.withUnsafeBytes { bytes in
                SecKeychainItemCreateFromContent(SecItemClass.genericPasswordItemClass, &list,
                    UInt32(data.count), bytes.baseAddress, keychain, itemAccess, nil)
            }
        }
    } }
    check(status)
    }
    print("created \(items.count) disposable item(s) for fixture \(args[1])")
} else {
    guard args[1] == "create" else { die("unknown fixture action") }
    print("created disposable keychain")
}
