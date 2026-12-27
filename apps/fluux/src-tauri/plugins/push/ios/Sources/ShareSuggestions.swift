import Foundation
import Intents
#if os(iOS) && canImport(WidgetKit)
import WidgetKit
#endif

/// Serializes donation and deletion so a late system callback cannot resurrect removed suggestions.
enum ShareSuggestions {
    private static let queue = DispatchQueue(label: "fluux.share-suggestions")
    private static var jobs: [(@escaping () -> Void) -> Void] = []
    private static var running = false

    private static func enqueue(_ work: @escaping (@escaping () -> Void) -> Void) {
        queue.async { jobs.append(work); next() }
    }
    private static func next() {
        guard !running, !jobs.isEmpty else { return }
        running = true
        let work = jobs.removeFirst()
        work { queue.async { running = false; next() } }
    }

    /// The widget redraws once the names confirm a new account.
    static func reloadWidgets() {
        #if os(iOS) && canImport(WidgetKit)
        if #available(iOS 14.0, *) { WidgetCenter.shared.reloadAllTimelines() }
        #endif
    }

    /// What became of a names write. A refused one is older than a write already admitted and changed nothing,
    /// leaving the saved names and the signed-out marker as they were. An admitted write that failed still
    /// advances the ordering fence, so an older write cannot slip past it, but published nothing.
    enum Outcome { case refused, failed, published }

    @discardableResult
    static func update(_ input: SharedNames, root: URL, order: NamesWriteOrder? = nil,
                       deleteAll: @escaping (@escaping (Error?) -> Void) -> Void = INInteraction.deleteAll,
                       delete: @escaping (String, @escaping (Error?) -> Void) -> Void = { INInteraction.delete(with: $0, completion: $1) },
                       accountChanged: @escaping () -> Void = ShareSuggestions.reloadWidgets,
                       completion: @escaping (Error?) -> Void) -> Outcome {
        if let order, !order.accepts(generation: input.generation, sequence: input.sequence) { completion(nil); return .refused }
        let old = SharedNames.load(root: root)
        // App Group ownership must change before any potentially stalled system callback.
        do { try NotificationMirror.writeNames(input, root: root) }
        catch { completion(error); return .failed }
        // The home-screen widget shows its list only for the account these names confirm.
        if old.account != input.account { accountChanged() }
        enqueue { finished in
            let retained = input.preserveIfEmpty && old.account == input.account && input.contacts.isEmpty && input.rooms.isEmpty
                ? old : input
            let removed = ConversationDestination.obsoleteIdentifiers(in: old, keeping: retained)
            func complete(_ error: Error?) {
                completion(error)
                finished()
            }
            var firstError: Error?
            func remove(_ remaining: ArraySlice<String>) {
                guard let id = remaining.first else { complete(firstError); return }
                delete(id) { error in
                    if firstError == nil { firstError = error }
                    remove(remaining.dropFirst())
                }
            }
            let version = root.appendingPathComponent("ShareSuggestionVersion")
            if old.account == nil || !FileManager.default.fileExists(atPath: version.path) {
                // The legacy format has no account ownership; clear it before enabling suggestions.
                deleteAll { error in
                    if error == nil { try? Data("1".utf8).write(to: version, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) }
                    complete(error)
                }
            } else { remove(removed[...]) }
        }
        return .published
    }

    static func remove(_ destination: ConversationDestination, completion: @escaping (Error?) -> Void) {
        enqueue { finished in
            guard let id = destination.identifier else { completion(nil); finished(); return }
            INInteraction.delete(with: id) { error in completion(error); finished() }
        }
    }

    static func donate(_ destination: ConversationDestination, root: URL, completion: @escaping (Error?) -> Void) {
        enqueue { finished in
            guard let intent = intent(for: destination, names: SharedNames.load(root: root), root: root) else {
                completion(nil); finished(); return
            }
            let interaction = INInteraction(intent: intent, response: nil)
            interaction.direction = .outgoing
            interaction.groupIdentifier = intent.conversationIdentifier
            interaction.donate { error in completion(error); finished() }
        }
    }

    /// The suggestion iOS shows for a conversation of the signed-in account.
    static func intent(for destination: ConversationDestination, names: SharedNames, root: URL) -> INSendMessageIntent? {
        guard destination.belongs(to: names), let id = destination.identifier else { return nil }
        let room = destination.type == "groupchat"
        let name = (room ? names.rooms : names.contacts)[destination.jid] ?? destination.jid
        let recipient = INPerson(personHandle: INPersonHandle(value: destination.jid, type: .unknown),
                                 nameComponents: nil, displayName: name, image: nil,
                                 contactIdentifier: nil, customIdentifier: id)
        let intent = INSendMessageIntent(recipients: [recipient], outgoingMessageType: .outgoingMessageText,
                                         content: nil, speakableGroupName: room ? INSpeakableString(spokenPhrase: name) : nil,
                                         conversationIdentifier: id, serviceName: nil, sender: nil, attachments: nil)
        #if os(iOS)
        if let url = NotificationMirror.imageURL(for: destination.jid, names: names, root: root),
           let data = try? Data(contentsOf: url) {
            if room { intent.setImage(INImage(imageData: data), forParameterNamed: \.speakableGroupName) }
            else { intent.setImage(INImage(imageData: data), forParameterNamed: \.recipients) }
        }
        #endif
        return intent
    }

    /// The conversation a tapped suggestion stands for, or nil for any other intent.
    static func destination(of intent: INIntent?) -> ConversationDestination? {
        ConversationDestination.decode((intent as? INSendMessageIntent)?.conversationIdentifier)
    }
}
