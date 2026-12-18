import Foundation
import HeraldCore
import UserNotifications

/// The custom part of a Herald push (`herald` in the payload), as the server sends it.
struct PushInfo {
    var itemId: Int
    var keyId: String
    var agent: String
    var revision: Int
    var preview: String?
    /// An agent's reply under the item, rather than the item itself.
    var isMessage: Bool
    /// That reply's row id (`message_row_id`; not `message_id`, the sender's own string id), if the
    /// server names it. Without it the app goes by delivery time.
    var messageRowId: Int?

    init?(_ userInfo: [AnyHashable: Any]) {
        guard let h = userInfo["herald"] as? [String: Any],
              let itemId = (h["item_id"] as? NSNumber)?.intValue,
              let keyId = h["key_id"] as? String,
              let agent = h["agent"] as? String
        else { return nil }
        self.itemId = itemId
        self.keyId = keyId
        self.agent = agent
        revision = (h["revision"] as? NSNumber)?.intValue ?? 1
        preview = h["preview"] as? String
        isMessage = (h["message"] as? Bool) ?? ((h["message"] as? NSNumber)?.boolValue ?? false)
        messageRowId = (h["message_row_id"] as? NSNumber)?.intValue
    }
}

/// What the human was shown, stored in the notification so an answer carries
/// exactly that version (never a later fetch).
struct Shown {
    var mac: String
    var revision: Int
    var options: [ItemOption]
    var kind: ItemKind = .question
    /// The kid of the key that sealed the item: an answer is sealed with the same key, so its agent can read it.
    var kid: String?

    static let key = "herald_shown"

    var userInfo: [String: Any] {
        var u: [String: Any] = ["mac": mac, "revision": revision, "kind": kind.rawValue,
                                "options": options.map { ["id": $0.id, "label": $0.label] }]
        if let kid { u["kid"] = kid }
        return u
    }

    init(mac: String, revision: Int, options: [ItemOption], kind: ItemKind, kid: String?) {
        self.kid = kid
        self.kind = kind
        self.mac = mac
        self.revision = revision
        self.options = options
    }

    init?(_ userInfo: [AnyHashable: Any]) {
        guard let s = userInfo[Shown.key] as? [String: Any], let mac = s["mac"] as? String else { return nil }
        kind = (s["kind"] as? String).flatMap(ItemKind.init(rawValue:)) ?? .question
        kid = s["kid"] as? String
        self.mac = mac
        revision = (s["revision"] as? NSNumber)?.intValue ?? 1
        options = (s["options"] as? [[String: String]] ?? []).compactMap { o in
            guard let id = o["id"], let label = o["label"] else { return nil }
            return ItemOption(id: id, label: label)
        }
    }
}

enum HeraldNotifications {
    static let categoryPrefix = "herald.item."
    static let keepCategories = 60
    /// The server sends this category with an agent's reply; one shared category.
    static let messageCategory = "herald.message"

    // MARK: Extension side: decrypt and decorate

    /// Replace the generic alert with the decrypted one and attach answer buttons.
    /// Leaves the content untouched if anything is missing (the generic text still shows).
    static func decorate(_ content: UNMutableNotificationContent) async {
        defer { HeraldWidgets.reloadAll() } // also covers decorateSummary
        // Only summaries use the extension's stored inbox, and they may be rare: on every push, drop it
        // if it's old (load does) or the app was reset.
        if let link = SetupStore.load() { _ = InboxCache.standard.load(for: link) } else { InboxCache.standard.delete() }
        if let summary = content.userInfo["herald"] as? [String: Any], summary["summary"] != nil {
            await decorateSummary(content, summary)
            return
        }
        guard let link = SetupStore.load(), let info = PushInfo(content.userInfo) else { return }
        let client = HeraldClient(link)
        if info.isMessage {
            await decorateMessage(content, client: client, info: info)
            return
        }

        var kind = ItemKind.notice
        var title = ""
        var excerpt: String?
        var options: [ItemOption] = []
        var allowText = false
        var isPrivate = false
        var mac = ""
        var kid: String?

        var image: ItemImage?

        if let p = info.preview, let preview = try? client.openPreview(p, agent: info.agent, keyId: info.keyId) {
            (kind, title, excerpt, options, allowText, isPrivate, mac) =
                (preview.kind, preview.title, preview.excerpt, preview.options ?? [], preview.allowText, preview.isPrivate, preview.mac)
            image = preview.image
            kid = Envelope.kid(of: p)
        } else if let item = try? await client.item(info.itemId), let c = client.decrypt(item).content {
            kid = item.envelope.flatMap(Envelope.kid(of:))
            // No preview (it didn't fit the push): fetch the item instead.
            (kind, title, excerpt, options, allowText, isPrivate, mac) =
                (c.kind, c.title, c.body.map { String($0.prefix(180)) }, c.options ?? [], c.allowText, c.isPrivate, c.mac)
            image = c.images?.first
        } else {
            return
        }

        if isPrivate {
            content.title = info.agent
            content.body = kind == .question ? "New question" : "New item"
            options = []
            allowText = false
        } else {
            content.title = title
            content.subtitle = info.agent
            content.body = excerpt ?? ""
        }

        if !isPrivate, let image, let attachment = await attachment(image, client: client, info: info) {
            content.attachments = [attachment]
        }

        let category = makeCategory(itemId: info.itemId, kind: kind, options: options, allowText: allowText)
        await register(category)
        content.categoryIdentifier = category.identifier
        var userInfo = content.userInfo
        userInfo[Shown.key] = Shown(mac: mac, revision: info.revision, options: options, kind: kind, kid: kid).userInfo
        content.userInfo = userInfo
    }

    /// An agent's reply: the item's title, and the newest agent message as the text. Reply… writes back.
    static func decorateMessage(_ content: UNMutableNotificationContent, client: HeraldClient, info: PushInfo) async {
        guard let item = try? await client.item(info.itemId) else { return }
        let d = client.decrypt(item)
        guard let c = d.content, let text = d.messages.last(where: { $0.sender == .agent })?.text else { return }
        if c.isPrivate {
            content.title = info.agent
            content.body = "New message"
        } else {
            content.title = c.title
            content.subtitle = info.agent
            content.body = text
        }
        await register(messageCategoryDefinition)
        content.categoryIdentifier = messageCategory
        // For "Reply…": the key the item is sealed with, so the reply is sealed with it without another fetch.
        var userInfo = content.userInfo
        userInfo[Shown.key] = Shown(mac: c.mac, revision: item.revision, options: [], kind: c.kind,
                                    kid: item.envelope.flatMap(Envelope.kid(of:))).userInfo
        content.userInfo = userInfo
    }

    static var messageCategoryDefinition: UNNotificationCategory {
        let reply = UNTextInputNotificationAction(identifier: "msg", title: "Reply…", options: [.authenticationRequired],
                                                  textInputButtonTitle: "Send", textInputPlaceholder: "Message")
        return UNNotificationCategory(identifier: messageCategory, actions: [reply], intentIdentifiers: [], options: [])
    }

    /// Several items held back (a burst, or quiet hours) arrive as one push listing
    /// their ids. Fetch and decrypt them, and show their titles instead of "3 new items".
    static func decorateSummary(_ content: UNMutableNotificationContent, _ summary: [String: Any]) async {
        guard let link = SetupStore.load() else { return }
        let ids = Set((summary["items"] as? [[String: Any]] ?? []).compactMap { ($0["id"] as? NSNumber)?.intValue })
        let client = HeraldClient(link)
        guard !ids.isEmpty, let inbox = try? await InboxCache.standard.sync(client, for: link) else { return }
        let items = inbox.items.filter { ids.contains($0.id) && $0.state.isOpen }.map(client.decrypt)
        guard !items.isEmpty else { return }
        let lines = items.prefix(4).map { item -> String in
            guard let c = item.content else { return "New item" }
            return c.isPrivate ? "New item" : "• \(c.title)"
        }
        let more = items.count - lines.count
        let agents = Set(items.map(\.server.agent))
        content.title = agents.count == 1 ? "\(agents.first!): \(items.count) new" : "\(items.count) new items"
        content.body = (lines + (more > 0 ? ["+\(more) more"] : [])).joined(separator: "\n")
    }

    /// The item's first image, decrypted into a temporary file for the notification
    /// (iOS moves it into its own store). Nil on any failure: the text still shows.
    static func attachment(_ image: ItemImage, client: HeraldClient, info: PushInfo) async -> UNNotificationAttachment? {
        guard let data = try? await client.image(image, itemId: info.itemId, agent: info.agent, keyId: info.keyId) else { return nil }
        let ext = image.mime == "image/png" ? "png" : "jpg"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("herald-\(UUID().uuidString).\(ext)")
        do {
            // The phone may be locked: "until first unlock", like the keychain item.
            try data.write(to: url, options: .completeFileProtectionUntilFirstUserAuthentication)
            return try UNNotificationAttachment(identifier: image.id, url: url, options: nil)
        } catch {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
    }

    static func makeCategory(itemId: Int, kind: ItemKind, options: [ItemOption], allowText: Bool) -> UNNotificationCategory {
        var actions: [UNNotificationAction] = options.map {
            // Answering is a decision: unlock (Face ID) first, but don't open the app.
            UNNotificationAction(identifier: "opt:\($0.id)", title: $0.label, options: [.authenticationRequired])
        }
        if allowText {
            actions.append(UNTextInputNotificationAction(identifier: "text", title: "Reply…", options: [.authenticationRequired],
                                                         textInputButtonTitle: "Send", textInputPlaceholder: "Your answer"))
        }
        if kind != .question {
            actions.append(UNTextInputNotificationAction(identifier: "msg", title: "Reply…", options: [.authenticationRequired],
                                                         textInputButtonTitle: "Send", textInputPlaceholder: "Message"))
        }
        switch kind {
        case .todo: actions.append(UNNotificationAction(identifier: "done", title: "Done", options: [.authenticationRequired]))
        case .notice: actions.append(UNNotificationAction(identifier: "dismiss", title: "Dismiss", options: []))
        case .question, .status: break
        }
        actions.append(UNNotificationAction(identifier: "snooze", title: "Snooze 1 hour", options: []))
        return UNNotificationCategory(identifier: "\(categoryPrefix)\(itemId)", actions: actions, intentIdentifiers: [],
                                      options: [.customDismissAction])
    }

    /// Add one item's category, keeping the newest few dozen and anything that isn't ours.
    static func register(_ category: UNNotificationCategory) async {
        let center = UNUserNotificationCenter.current()
        let existing = await center.notificationCategories()
        let ours = existing.filter { $0.identifier.hasPrefix(categoryPrefix) && $0.identifier != category.identifier }
            .sorted { (Int($0.identifier.dropFirst(categoryPrefix.count)) ?? 0) > (Int($1.identifier.dropFirst(categoryPrefix.count)) ?? 0) }
            .prefix(keepCategories - 1)
        let others = existing.filter { !$0.identifier.hasPrefix(categoryPrefix) }
        center.setNotificationCategories(Set(others).union(ours).union([category]))
        // setNotificationCategories is asynchronous inside the system; give it a moment
        // before the notification that uses the new category is shown.
        try? await Task.sleep(nanoseconds: 300_000_000)
    }

    // MARK: App side: act on a button

    /// Returns true if the response was a Herald action (handled, or reported as failed).
    static func handle(_ response: UNNotificationResponse) async -> Bool {
        let action = response.actionIdentifier
        guard action != UNNotificationDefaultActionIdentifier else { return false }
        let userInfo = response.notification.request.content.userInfo
        guard let link = SetupStore.load(), let info = PushInfo(userInfo) else { return false }
        let client = HeraldClient(link)
        let shown = Shown(userInfo)
        if action == UNNotificationDismissActionIdentifier {
            // Swiping a notice's notification away means "seen, done with it". Questions
            // and to-dos stay open in the inbox: clearing an alert isn't an answer.
            if shown?.kind == .notice { try? await client.act(.dismiss, itemId: info.itemId) }
            return true
        }
        // One answer per notification: a retry of the same tap is the same answer.
        let answerId = "n-" + String(response.notification.request.identifier.prefix(60))

        do {
            if action.hasPrefix("opt:"), let shown {
                let optionId = String(action.dropFirst(4))
                try await client.answer(itemId: info.itemId, agent: info.agent, keyId: info.keyId,
                                        shownRevision: shown.revision, shownMac: shown.mac, optionId: optionId,
                                        optionLabel: shown.options.first { $0.id == optionId }?.label, answerId: answerId,
                                        itemKid: shown.kid)
            } else if action == "text", let shown, let text = (response as? UNTextInputNotificationResponse)?.userText,
                      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                try await client.answer(itemId: info.itemId, agent: info.agent, keyId: info.keyId,
                                        shownRevision: shown.revision, shownMac: shown.mac, text: text, answerId: answerId,
                                        itemKid: shown.kid)
            } else if action == "msg", let text = (response as? UNTextInputNotificationResponse)?.userText,
                      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                try await client.sendMessage(text, itemId: info.itemId, agent: info.agent, keyId: info.keyId, itemKid: shown?.kid)
            } else if action == "done" {
                try await client.act(.done, itemId: info.itemId)
            } else if action == "dismiss" {
                try await client.act(.dismiss, itemId: info.itemId)
            } else if action == "snooze" {
                try await client.snooze(itemId: info.itemId, for: "1h")
            } else {
                return false
            }
        } catch {
            await reportFailure(error)
        }
        return true
    }

    /// A lock-screen tap that didn't reach the server must not vanish silently.
    static func reportFailure(_ error: Error) async {
        let content = UNMutableNotificationContent()
        content.title = "Herald: not sent"
        content.body = "Your answer didn't reach the server (\(error.localizedDescription)). Open Herald to try again."
        content.sound = .default
        let request = UNNotificationRequest(identifier: "herald.failure.\(UUID().uuidString)", content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }
}
