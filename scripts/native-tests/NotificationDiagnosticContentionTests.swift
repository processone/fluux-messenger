import Foundation
import SQLite3

/// FLM-41: real app/extension lock contention must recover without weakening FLM-31's lifecycle regression.
@main struct DiagnosticContentionChecks {
    static let writerCount = 4
    static let entriesPerWriter = 50

    static func require(_ condition: Bool, _ message: String) throws {
        if !condition { throw NSError(domain: "DiagnosticContentionChecks", code: 1,
                                      userInfo: [NSLocalizedDescriptionKey: message]) }
    }
    static func entry(version: String, correlation: UUID = UUID()) -> NotificationDiagnostic.Entry {
        .init(version: version, time: Date().timeIntervalSince1970, correlation: correlation,
              decision: .received, durationMs: nil)
    }
    static func main() throws {
        setbuf(stdout, nil)
        if CommandLine.arguments[1] == "writer" {
            let root = URL(fileURLWithPath: CommandLine.arguments[2])
            let marker = UUID(uuidString: CommandLine.arguments[3])!
            let version = CommandLine.arguments[4]
            let correlation = UUID()
            FileHandle.standardOutput.write(Data("ready\n".utf8))
            _ = FileHandle.standardInput.readData(ofLength: 1)
            let deadline = ProcessInfo.processInfo.systemUptime + DiagnosticBurst.allowance
            var unavailable = 0
            for _ in 0..<entriesPerWriter {
                let value = entry(version: version, correlation: correlation)
                unavailable += try DiagnosticBurst.land(by: deadline) {
                    let store = try NotificationDiagnostic(root: root)
                    try store.append(value, session: marker)
                }
            }
            FileHandle.standardOutput.write(Data("\(unavailable)\n".utf8))
            return
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let version = CommandLine.arguments[1]
        let store = try NotificationDiagnostic(root: root)
        try store.activate()
        let marker = try store.session()!
        var blocker: OpaquePointer?
        try require(sqlite3_open_v2(NotificationDiagnostic.databaseURL(root: root).path, &blocker, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK,
                    "open competing SQLite connection")
        defer { sqlite3_close(blocker) }
        // FLM-313: in rollback-journal mode the competing COMMIT returns SQLITE_BUSY while any connection holds a
        // shared lock, and the store's BEGIN IMMEDIATE retries take one briefly. Wait those out instead of
        // failing. Lock-hold checks are taken before COMMIT, so this cannot hide a store that gives up early.
        sqlite3_busy_timeout(blocker, 5_000)
        func sql(_ text: String) throws {
            try require(sqlite3_exec(blocker, text, nil, nil, nil) == SQLITE_OK, "competing transaction: \(text)")
        }
        func exported() throws -> [[String: Any]] {
            try JSONSerialization.jsonObject(with: store.export()) as! [[String: Any]]
        }

        // Hold a real writer beyond the former allowance (some Apple SQLite versions overrun 150 ms).
        // This is an intentional lock duration, not a delay for asynchronous settling.
        try sql("BEGIN IMMEDIATE")
        let started = DispatchSemaphore(value: 0), finished = DispatchSemaphore(value: 0)
        var outcome: Result<Void, Error>?
        DispatchQueue.global().async {
            started.signal()
            outcome = Result {
                let value = entry(version: version)
                try store.append(value, session: marker)
            }
            finished.signal()
        }
        started.wait()
        let premature = finished.wait(timeout: .now() + .milliseconds(1250))
        try sql("COMMIT")
        if premature == .timedOut { finished.wait() }
        print("Held writer for 1250 ms; blocked append result: \(String(describing: outcome))")
        try require(premature == .timedOut, "append exhausted its lock allowance before the competing writer finished")
        try outcome!.get()
        try require(exported().count == 1, "released writer must persist exactly one diagnostic entry")

        // A sustained lock must still fail closed, leave committed entries intact and release its transaction.
        try sql("BEGIN IMMEDIATE")
        let began = ProcessInfo.processInfo.systemUptime
        var unavailable = false
        do { try store.append(entry(version: version), session: marker) }
        catch NotificationDiagnostic.Failure.unavailable { unavailable = true }
        let elapsed = ProcessInfo.processInfo.systemUptime - began
        try sql("COMMIT")
        try require(unavailable, "sustained contention must remain a recoverable storage failure")
        try require(elapsed < 15, "diagnostic lock wait must remain bounded")
        try require(exported().count == 1, "failed acquisition must not alter committed diagnostics")
        try store.append(entry(version: version), session: marker)
        try require(exported().count == 2, "same connection must recover after contention")
        print("Sustained lock returned unavailable after \(elapsed) seconds; committed entries survived and the connection recovered")

        // Fail the second insert in a real batch: the first insert must roll back too.
        try sql("CREATE TRIGGER reject_second_batch_entry BEFORE INSERT ON entries WHEN (SELECT COUNT(*) FROM entries) >= 3 BEGIN SELECT RAISE(ABORT, 'fixture rejection'); END")
        var batchFailed = false
        do { try store.append([entry(version: version), entry(version: version), entry(version: version)], session: marker) }
        catch NotificationDiagnostic.Failure.unavailable { batchFailed = true }
        try sql("DROP TRIGGER reject_second_batch_entry")
        try require(batchFailed && exported().count == 2, "a failed widget batch must leave no partial diagnostic sequence")
        print("Widget batch insert failure rolled back every new entry")

        try store.reset(active: true)
        let next = try store.session()!
        var children: [(process: Process, input: Pipe, output: Pipe)] = []
        // Runs before the scratch folder's removal above: a writer still running would write into a
        // removed folder and add errors that hide the first failure.
        defer {
            for child in children where child.process.isRunning { child.process.terminate() }
            for child in children { child.process.waitUntilExit() }
        }
        for _ in 0..<writerCount {
            let process = Process(), input = Pipe(), output = Pipe()
            process.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
            process.arguments = ["writer", root.path, next.uuidString, version]
            process.standardInput = input
            process.standardOutput = output
            try process.run()
            children.append((process, input, output))
            let ready = output.fileHandleForReading.readData(ofLength: 6)
            try require(ready == Data("ready\n".utf8), "child writer must reach the shared start gate")
        }
        let burstStart = ProcessInfo.processInfo.systemUptime
        for child in children { child.input.fileHandleForWriting.write(Data([1])); try child.input.fileHandleForWriting.close() }
        for child in children { child.process.waitUntilExit() }
        let burst = String(format: "%.1f", ProcessInfo.processInfo.systemUptime - burstStart)
        let statuses = children.map { $0.process.terminationStatus }
        try require(statuses.allSatisfy { $0 == 0 },
                    "concurrent app/extension writers must finish without a trap; exit statuses \(statuses)")
        let counts = children.compactMap {
            Int(String(decoding: $0.output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines))
        }
        try require(counts.count == writerCount, "each writer must report its unavailable attempts")
        let burstUnavailable = counts.reduce(0, +)
        let entries = try exported()
        let runs = Dictionary(grouping: entries, by: { $0["correlation"] as! String })
        print("Exported \(entries.count) entries across \(runs.count) processing markers: \(runs.values.map { $0.count }.sorted())")
        try require(entries.count == writerCount * entriesPerWriter && runs.count == writerCount &&
                    runs.values.allSatisfy { $0.count == entriesPerWriter },
                    "all four processes must persist their 50 diagnostic entries")
        print("\(writerCount) processes exported \(entries.count) entries in \(burst) s: \(entriesPerWriter) per random processing marker; " +
              "the store answered \(burstUnavailable) attempts as unavailable")
        print(String(data: try store.export(), encoding: .utf8)!)
        try store.reset(active: false)
        try store.append(entry(version: version), session: next)
        try require(exported().isEmpty && store.session() == nil, "logout must reject late work after concurrent writes")
        print("FLM-41 contention recovery, bounded failure, cross-process writes and logout passed")
    }
}
