import Foundation

/// Concurrent writers in the diagnostic tests. The store refuses a write after its 2 s lock wait, a bound
/// the contention test asserts; on a busy disk, where one write takes about 50 ms, four writers' queue
/// outlasts that wait. The burst checks count landed entries, so a writer repeats the same entry until it
/// lands, and the shared deadline still fails a burst that cannot finish in time.
enum DiagnosticBurst {
    /// Seconds for a whole burst. With 64 ms writes, a 300-write burst took up to 46 s.
    static let allowance: TimeInterval = 120

    /// Repeats `write` after each `Failure.unavailable` and returns how many attempts the store answered that
    /// way. No attempt starts, and no success counts, once `deadline` (system uptime) has passed, so slow
    /// successes cannot stretch the burst either. Any other error ends the burst at once.
    static func land(by deadline: TimeInterval, _ write: () throws -> Void) throws -> Int {
        var unavailable = 0
        func inTime() -> Bool { ProcessInfo.processInfo.systemUptime < deadline }
        while inTime() {
            do { try write() } catch NotificationDiagnostic.Failure.unavailable { unavailable += 1; continue }
            if inTime() { return unavailable }
            break
        }
        throw NSError(domain: "DiagnosticBurst", code: 1, userInfo: [NSLocalizedDescriptionKey:
            "the burst deadline passed before this diagnostic write landed in time; \(unavailable) attempts were unavailable"])
    }
}
