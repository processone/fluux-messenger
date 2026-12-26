import Foundation

/// Concurrent writers in the diagnostic tests. The store refuses a write after its 2 s lock wait, a bound
/// the contention test asserts; on a busy disk, where one write takes about 50 ms, four writers' queue
/// outlasts that wait. The burst checks count landed entries, so a writer repeats the same entry until it
/// lands, and the shared deadline still fails a write that never does.
enum DiagnosticBurst {
    /// Seconds for a whole burst. With 64 ms writes, a 300-write burst took up to 46 s.
    static let allowance: TimeInterval = 120

    /// Repeats `write` after each `Failure.unavailable` until `deadline` (system uptime) passes and returns
    /// how many attempts the store refused. Any other error ends the burst at once.
    static func land(by deadline: TimeInterval, _ write: () throws -> Void) throws -> Int {
        var refused = 0
        while true {
            do { try write(); return refused }
            catch NotificationDiagnostic.Failure.unavailable {
                refused += 1
                guard ProcessInfo.processInfo.systemUptime < deadline else {
                    throw NSError(domain: "DiagnosticBurst", code: 1, userInfo: [NSLocalizedDescriptionKey:
                        "a diagnostic write was still refused after \(refused) bounded lock waits, past the burst deadline"])
                }
            }
        }
    }
}
