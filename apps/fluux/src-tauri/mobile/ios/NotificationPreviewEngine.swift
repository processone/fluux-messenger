import Foundation

@_silgen_name("fluux_nse_new") private func newHandle() -> UnsafeMutableRawPointer
@_silgen_name("fluux_nse_cancel") private func cancelHandle(_ handle: UnsafeMutableRawPointer)
@_silgen_name("fluux_nse_free") private func freeHandle(_ handle: UnsafeMutableRawPointer)
// The engine asks this after each socket's TLS check and before every credential write, so a
// snapshot revoked or replaced mid-attempt (the app revokes it first when the minimum level
// changes) cannot authenticate.
@_silgen_name("fluux_nse_preview_gated") private func preview(_ handle: UnsafeMutableRawPointer, _ input: UnsafePointer<UInt8>, _ count: Int,
                                                     _ output: UnsafeMutablePointer<UInt8>, _ capacity: Int,
                                                     _ gate: @convention(c) (UnsafeMutableRawPointer?) -> Bool,
                                                     _ context: UnsafeMutableRawPointer?) -> Int

private final class PolicyGate {
    let isCurrent: () -> Bool
    init(_ isCurrent: @escaping () -> Bool) { self.isCurrent = isCurrent }
}
private let policyGate: @convention(c) (UnsafeMutableRawPointer?) -> Bool = { context in
    guard let context else { return false }
    return Unmanaged<PolicyGate>.fromOpaque(context).takeUnretainedValue().isCurrent()
}

private final class RustPreviewInvocation {
    let handle = newHandle()
    private let lock = NSLock()
    private var cancelled = false
    deinit { freeHandle(handle) }
    var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelled }
    func cancel() {
        lock.lock(); cancelled = true; lock.unlock()
        cancelHandle(handle)
    }
}
enum NotificationPreviewEngine {
    // Storage closures let the native regression harness exercise the actual worker and FFI
    // ordering with in-memory credentials, without accessing a real keychain.
    static func run(_ input: Data, account: String, root: URL, isCurrent: @escaping () -> Bool,
                    loadToken: @escaping (String) -> PreviewToken = { PreviewToken.load(for: $0) },
                    recordToken: @escaping (PreviewToken.Change, PreviewToken) -> Void = { change, credential in
                        PreviewToken.recordLocked(change, after: credential,
                            snapshotCurrent: { PreviewKeychain.publishedAccount() == credential.account })
                    }, uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
                    completion: @escaping (PreviewResult?) -> Void) -> () -> Void {
        let invocation = RustPreviewInvocation()
        let queuedAt = uptime()
        DispatchQueue.global(qos: .utility).async {
            // The server rotates FAST tokens during sign-in, not during local storage.
            // Read the latest credential only after the previous lookup has stored its successor.
            let result: PreviewResult? = PreviewToken.withSignInLock(root: root) {
                guard !invocation.isCancelled,
                      var values = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any],
                      let budget = values["deadline_ms"] as? Int else { return nil }
                let deadline = queuedAt + Double(min(7000, max(0, budget))) / 1000
                // Queueing uses the same delivery budget. Below 250 ms, skip sign-in
                // rather than rotate a token for a notification about to expire.
                guard deadline - uptime() >= 0.25 else { return nil }
                let credential: PreviewToken? = (try? PreviewToken.withStateLock(root: root) {
                    guard !invocation.isCancelled, isCurrent() else { return nil }
                    return loadToken(account)
                }) ?? nil
                guard let credential else { return nil }
                let remaining = Int(max(0, deadline - uptime()) * 1000)
                guard remaining >= 250, !invocation.isCancelled else { return nil }
                values["deadline_ms"] = remaining
                values["user_agent_id"] = credential.userAgentId
                values["fast_token"] = credential.token
                guard let bytes = try? JSONSerialization.data(withJSONObject: values) else { return nil }
                var output = [UInt8](repeating: 0, count: 64 * 1024)
                let gate = PolicyGate(isCurrent)
                let count = bytes.withUnsafeBytes { input in
                    output.withUnsafeMutableBufferPointer { output in
                        preview(invocation.handle, input.bindMemory(to: UInt8.self).baseAddress!, input.count, output.baseAddress!, output.count,
                                policyGate, Unmanaged.passUnretained(gate).toOpaque())
                    }
                }
                withExtendedLifetime(gate) {}
                guard count > 0, count <= output.count,
                      let result = try? JSONDecoder().decode(PreviewResult.self, from: Data(output.prefix(count))),
                      result.events.count <= 100 else { return nil }
                // Preserve rotation/refusal after delivery expiry, but serialize the capability
                // check and write with immediate app revocation, not with its network work.
                let change = result.fastToken.map { PreviewToken.Change.rotate(token: $0.token, expiry: $0.expiry) }
                    ?? (result.tokenRefused == true ? .clear : nil)
                if let change = change {
                    try? PreviewToken.withStateLock(root: root) {
                        guard isCurrent() else { return }
                        recordToken(change, credential)
                    }
                }
                return result
            } ?? nil
            completion(result)
        }
        return { invocation.cancel() }
    }
}
