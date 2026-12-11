import Foundation

struct PreviewEvent: Codable {
    let uid: String
    let id: String
    var originId: String? = nil
    let kind: String
    var body: String?
    let mutation: String?
    let target: String?
    let text: String?
}
struct PreviewResult: Codable {
    let events: [PreviewEvent]
    let complete: Bool
    /// The server refused the archive query: it has no archive to read the pushed message from.
    var archiveUnavailable: Bool? = nil
    /// A FAST token the server issued while the extension signed in.
    var fastToken: IssuedToken? = nil
    /// The server refused the FAST token the extension signed in with.
    var tokenRefused: Bool? = nil
    var lookup: PreviewLookupDiagnostic? = nil

    private enum CodingKeys: String, CodingKey {
        case events, complete, archiveUnavailable, fastToken, tokenRefused
    }
}

extension PreviewResult {
    static func decode(preview: Data, lookup: Data) throws -> PreviewResult {
        let decoder = JSONDecoder()
        var result = try decoder.decode(Self.self, from: preview)
        // Missing or unreadable telemetry must not suppress a preview or a token update.
        result.lookup = try? decoder.decode(PreviewLookupDiagnostic.self, from: lookup)
        return result
    }
}

/// The Rust lookup contributes only these codes and a monotonic duration to the journal.
struct PreviewLookupDiagnostic: Codable, Equatable {
    enum Stage: String, Codable {
        case complete, preparation, connect, tls, authentication, mamQuery, mamPagination, mamLimit, deadline
    }
    enum Reason: String, Codable {
        case finished, invalidRequest, connectionFailed, negotiationFailed, certificateRejected, policyRefused, policyUnsupported
        case capabilityRetired, exchangeFailed, credentialsRefused, fastUnavailable, responseFailed, archiveUnavailable
        case cursorStalled, pageCount, pageSize, unhandledCount, stanzaCount, wireSize, budgetExpired, cancelled
    }
    let stage: Stage
    let reason: Reason
    let elapsedMs: UInt64
}
struct IssuedToken: Codable {
    let token: String
    let expiry: String
}
struct PreviewSelection {
    var body: String?
    var claimed: [String] = []
    var removeRequests: [String] = []
}
struct PreviewWords: Codable {
    static var localized: PreviewWords {
        func word(_ key: String) -> String { NSLocalizedString(key, tableName: "NotificationPreviews", bundle: .main, value: key == "activity" ? "New activity" : key, comment: "") }
        return PreviewWords(activity: word("activity"), reaction: word("reaction"), edit: word("edit"), retraction: word("retraction"), messages: word("messages"))
    }
    let activity: String
    let reaction: String
    let edit: String
    let retraction: String
    let messages: String
    func format(_ template: String, nickname: String, text: String = "", count: Int = 0) -> String {
        template.replacingOccurrences(of: "{{nickname}}", with: nickname)
            .replacingOccurrences(of: "{{text}}", with: text)
            .replacingOccurrences(of: "{{count}}", with: String(count))
    }
}

/// Transport-only policy from docs/NOTIFICATION_CONTENT.md, before any opted-in archive preview.
enum NotificationContent {
    /// Why the pushed body was replaced by the fallback or kept. The diagnostic export records
    /// it, so the vocabulary stays closed and never carries the body.
    enum Transport: String, Codable {
        case encryptedFlag, blankBody, legacyPlaceholder, preservedFallbackText, preservedText
    }

    static func transportBody(_ body: String, encrypted: Bool?, activity: String) -> (body: String, transport: Transport) {
        let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
        if encrypted == true { return (activity, .encryptedFlag) }
        if trimmed.isEmpty { return (activity, .blankBody) }
        let placeholder = ["This message is encrypted", "[OpenPGP-encrypted message]", "[Encrypted message: could not decrypt]"].contains(trimmed)
        if encrypted != false && placeholder { return (activity, .legacyPlaceholder) }
        let kept = previewText(body)
        // Kept text that reads like the fallback looks identical on screen, so it is told apart.
        return (kept, kept.trimmingCharacters(in: .whitespacesAndNewlines) == activity ? .preservedFallbackText : .preservedText)
    }

    /// Twin of `stripQuotedLines` in the SDK: drop every line starting with `>` outside a code
    /// fence. A text made only of quote lines keeps its quote, `>` included.
    static func previewText(_ text: String) -> String {
        guard text.contains(">") else { return text }
        var kept: [Substring] = []
        var inFence = false
        var dropped = false
        // CRLF is one Character in Swift and lone CR separates lines too: normalize first.
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        for line in normalized.split(separator: "\n", omittingEmptySubsequences: false) {
            if !inFence && line.hasPrefix(">") { dropped = true; continue }
            if (line.components(separatedBy: "```").count - 1) % 2 == 1 { inFence.toggle() }
            kept.append(line)
        }
        guard dropped else { return text }
        // Trim whole blank lines only, so filtering twice (Rust, then Swift) gives the same text.
        let first = kept.firstIndex { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? kept.endIndex
        let joined = kept[first...].joined(separator: "\n")
        let remaining = String(joined.reversed().drop(while: { $0.isWhitespace || $0.isNewline }).reversed())
        return remaining.isEmpty ? normalized.trimmingCharacters(in: .whitespacesAndNewlines) : remaining
    }
}
