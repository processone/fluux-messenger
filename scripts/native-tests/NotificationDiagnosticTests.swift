import Foundation
import SQLite3

/// FLM-31 approved privacy, retention, logout and concurrent app/extension intent.
@main struct DiagnosticChecks {
    // A paired-device reader uses the exact App Group path, not the app's export API.
    static func libraryJournal(root: URL, version: String) throws {
        let files = FileManager.default
        let account = "juliet@capulet.example"
        let publication = UUID().uuidString
        func publishNames(in directory: URL, account: String?, publication: String) throws {
            var names = ["publication": publication]
            names["account"] = account
            try JSONEncoder().encode(names).write(to: directory.appendingPathComponent("NotificationNames.json"))
            try Data(publication.utf8).write(to: directory.appendingPathComponent("NotificationOwner"))
        }
        // If cleanup imported the old journal, its still-current owner would keep the old row alive.
        try publishNames(in: root, account: account, publication: publication)
        let priorRoot = root.appendingPathComponent("prior-install", isDirectory: true)
        try files.createDirectory(at: priorRoot, withIntermediateDirectories: false)
        try publishNames(in: priorRoot, account: account, publication: publication)
        do {
            let prior = try NotificationDiagnostic(root: priorRoot)
            try prior.activate()
            try prior.append(.init(version: version, time: Date().timeIntervalSince1970, correlation: UUID(),
                                   decision: .previewsOff, durationMs: nil), session: prior.session()!)
        }
        let legacy = root.appendingPathComponent("NotificationDiagnostic.sqlite")
        try files.moveItem(at: NotificationDiagnostic.databaseURL(root: priorRoot), to: legacy)
        NotificationDiagnostic.clean(root: root)

        let readablePath = root.appendingPathComponent("Library/NotificationDiagnostic.sqlite")
        func onDiskDecisions() -> [String] {
            var reader: OpaquePointer?
            defer { sqlite3_close(reader) }
            precondition(sqlite3_open_v2(readablePath.path, &reader, SQLITE_OPEN_READONLY, nil) == SQLITE_OK,
                         "A read-only SQLite reader must open Library/NotificationDiagnostic.sqlite")
            var rows: OpaquePointer?
            defer { sqlite3_finalize(rows) }
            precondition(sqlite3_prepare_v2(reader, "SELECT json_extract(CAST(data AS TEXT), '$.decision') FROM entries ORDER BY id",
                                         -1, &rows, nil) == SQLITE_OK)
            var decisions: [String] = []
            while true {
                switch sqlite3_step(rows) {
                case SQLITE_ROW: decisions.append(String(cString: sqlite3_column_text(rows, 0)))
                case SQLITE_DONE: return decisions
                default: preconditionFailure("The standalone SQLite journal must be readable")
                }
            }
        }
        precondition(onDiskDecisions().isEmpty, "The old journal must not be copied to the newly readable path")
        precondition(!files.fileExists(atPath: legacy.path), "Launch cleanup must retire the root journal")

        NotificationDiagnostic.published(root: root, account: account, changed: false)
        let record = PreviewTrace.recorder(root: root)
        record(.received, nil)
        record(.droppedQuietRoom, nil)
        let decisions = onDiskDecisions()
        precondition(decisions == ["received", "droppedQuietRoom"], "The extension recorder must reach the Library journal")
        let exported = try NotificationDiagnostic(root: root).export()
        let entries = try JSONDecoder().decode([NotificationDiagnostic.Entry].self, from: exported)
        precondition(entries.map(\.decision) == [.received, .droppedQuietRoom], "The app export must read the same journal")
        precondition(!files.fileExists(atPath: legacy.path), "Recording must not recreate the root journal")
        print("Library/NotificationDiagnostic.sqlite (read-only SQLite): \(decisions.joined(separator: ", ")); app export agrees")

        try publishNames(in: root, account: nil, publication: UUID().uuidString)
        NotificationDiagnostic.published(root: root, account: nil, changed: true)
        record(.preview, nil)
        let afterLogout = onDiskDecisions()
        precondition(afterLogout.isEmpty, "Logout and a late writer must leave the readable file empty")
        print("Library/NotificationDiagnostic.sqlite after logout and a late writer: \(afterLogout.count) rows; root journal retired")
    }

    static func main() throws {
        let version = CommandLine.arguments[1]
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let libraryFixture = root.appendingPathComponent("library-path-fixture", isDirectory: true)
        try FileManager.default.createDirectory(at: libraryFixture, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try libraryJournal(root: libraryFixture, version: version)
        let store = try NotificationDiagnostic(root: root)
        func check(_ value: Bool) { assert(value) }
        let now = Date().timeIntervalSince1970
        try store.activate()
        let session = try store.session()!
        let correlation = UUID()
        func entry(_ decision: PreviewDecision = .nothingNew, time: TimeInterval = now) -> NotificationDiagnostic.Entry {
            .init(version: version, time: time, correlation: correlation, decision: decision, durationMs: 712)
        }
        for _ in 0..<(NotificationDiagnostic.limit + 17) { try store.append(entry(), session: session, now: now) }
        func entries(at time: TimeInterval = now) throws -> [[String: Any]] {
            try JSONSerialization.jsonObject(with: store.export(now: time)) as! [[String: Any]]
        }
        let bounded = try entries()
        assert(bounded.count == NotificationDiagnostic.limit)
        assert(Set(bounded[0].keys) == Set(["version", "time", "correlation", "decision", "durationMs"]))
        assert(bounded[0]["version"] as? String == version)
        assert(bounded[0]["correlation"] as? String == correlation.uuidString)
        assert(bounded[0]["decision"] as? String == "nothingNew")
        assert(bounded[0]["durationMs"] as? Int == 712)
        check(try entries(at: now + NotificationDiagnostic.lifetime - 1).count == NotificationDiagnostic.limit)
        check(try entries(at: now + NotificationDiagnostic.lifetime).isEmpty)
        // A backdated/future entry cannot survive retention or a clock rollback.
        try store.append(entry(time: now - NotificationDiagnostic.lifetime), session: session, now: now)
        try store.append(entry(time: now + 1), session: session, now: now)
        check(try entries().isEmpty)
        try store.append(entry(.preview), session: session, now: now)
        try store.reset(active: false)
        try store.append(entry(.noEngineResult), session: session, now: now)
        check(try store.session() == nil)
        check(try entries().isEmpty)
        // A new session/account never accepts a late callback from the old extension.
        try store.activate()
        try store.append(entry(), session: session, now: now)
        check(try entries().isEmpty)
        let next = try store.session()!
        assert(next != session)
        let concurrentEntry = entry(.appDuplicate)
        let workers = DispatchGroup(), tally = NSLock()
        let burstStart = ProcessInfo.processInfo.systemUptime, deadline = burstStart + DiagnosticBurst.allowance
        var unavailable = 0
        for _ in 0..<4 {
            workers.enter()
            DispatchQueue.global().async {
                defer { workers.leave() }
                var mine = 0
                for _ in 0..<75 {
                    mine += try! DiagnosticBurst.land(by: deadline) {
                        let connection = try NotificationDiagnostic(root: root)
                        try connection.append(concurrentEntry, session: next, now: now)
                    }
                }
                tally.lock(); unavailable += mine; tally.unlock()
            }
        }
        workers.wait()
        check(try entries().count == NotificationDiagnostic.limit)
        let burst = String(format: "%.1f", ProcessInfo.processInfo.systemUptime - burstStart)
        print("Concurrent writers: 4 x 75 appends landed in \(burst) s; the store answered \(unavailable) attempts as unavailable")
        try store.reset(active: false)
        check(try entries().isEmpty)
        // Widget events keep the operation timestamps and share the push's marker in one append.
        try store.activate()
        let widgetMarker = UUID()
        let record = PreviewTrace.batchRecorder(root: root, correlation: widgetMarker)
        let widgetTime = Date().timeIntervalSince1970 - 3
        let widgetEvents: [PreviewTrace.Event] = [
            .init(decision: .widgetRowSelected, time: widgetTime),
            .init(decision: .widgetWriteSucceeded, time: widgetTime + 1),
            .init(decision: .widgetReloadRequested, time: widgetTime + 2),
        ]
        record(widgetEvents)
        let widgetEntries = try JSONSerialization.jsonObject(with: store.export()) as! [[String: Any]]
        assert(widgetEntries.map { $0["decision"] as! String } == ["widgetRowSelected", "widgetWriteSucceeded", "widgetReloadRequested"])
        assert(widgetEntries.map { $0["time"] as! Double } == widgetEvents.map(\.time))
        assert(widgetEntries.allSatisfy { $0["correlation"] as? String == widgetMarker.uuidString &&
            Set($0.keys) == ["version", "time", "correlation", "decision"] })
        try store.reset(active: true)
        record(widgetEvents)
        let stale = try JSONSerialization.jsonObject(with: store.export()) as! [[String: Any]]
        assert(stale.isEmpty, "A late widget batch must not restore the previous session")
        let current = try store.session()!
        try store.append(Array(repeating: entry(time: now), count: NotificationDiagnostic.limit + 17), session: current, now: now)
        check(try entries().count == NotificationDiagnostic.limit)
        print("FLM-31: exact version, time, random marker, decision and duration only; 200-entry cap, 48-hour expiry, logout, stale-session rejection, concurrent writers and timestamped widget batches passed")
    }
}
