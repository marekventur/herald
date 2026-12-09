import Foundation
#if canImport(os)
import os
#endif

/// Which closed items have an agent reply the human hasn't opened yet. Kept per device.
///
/// An agent may write under an item after it closed (an answer typed into the question's field
/// closes it as `answered`, and the agent often replies to that). The server leaves the item
/// closed, so without this the reply would sit in History while its push points nowhere.
public struct ReplyTracker: Codable, Equatable, Sendable {
    /// Item id → the newest agent message id seen there.
    public var seen: [Int: Int] = [:]
    /// Set by the first fetch: replies that were already there then aren't news.
    public var seeded = false

    public init() {}

    /// The newest agent message under the item (message ids grow over time).
    public static func latestAgentMessage(_ item: ServerItem) -> Int? {
        item.messages?.filter { $0.sender == .agent }.map(\.id).max()
    }

    /// Without the pushed message's id: how much later than the notification's delivery a message
    /// may be stamped and still count as shown by it. Small, so a quick second follow-up isn't
    /// swallowed; it only has to cover the gap between the server's clock and the phone's.
    public static let deliveryTolerance: TimeInterval = 2

    /// A closed item with an agent message that is both after the last one seen here and written
    /// after the item closed. The second rule always applies: what the agent wrote while the item was
    /// open was in the inbox, so it's never a "new reply" (closed on another device, by the agent, or
    /// by expiry, without this device noticing). A timestamp that doesn't parse counts as new: better
    /// shown once than missed (update(with:) logs it).
    public func hasUnread(_ item: ServerItem) -> Bool {
        guard seeded, !item.state.isOpen, item.state != .deleted, !item.contentDeleted else { return false }
        let seenId = seen[item.id] ?? 0
        let closed = item.closedAt.flatMap(Self.date)
        return item.messages?.contains { m in
            guard m.sender == .agent, m.id > seenId else { return false }
            guard let closed else { return true }
            return Self.date(m.at).map { $0 > closed } ?? true
        } ?? false
    }

    /// The item was opened: everything the agent wrote so far is read.
    public mutating func markSeen(_ item: ServerItem) {
        guard let latest = Self.latestAgentMessage(item) else { return }
        seen[item.id] = max(latest, seen[item.id] ?? 0)
    }

    /// The human acted on a reply's notification (tapped it, answered or dismissed it): what it
    /// showed is read, a later message isn't. `messageId` is the pushed message's row id
    /// (`message_row_id`), when the push names it; otherwise its delivery time decides, within
    /// `deliveryTolerance`. A message whose time doesn't parse isn't provably shown: it stays unread.
    /// The id is trusted only if it is an agent message under this item; otherwise the time decides.
    public mutating func markSeen(_ item: ServerItem, messageId: Int?, deliveredAt date: Date) {
        let latest: Int?
        if let messageId, item.messages?.contains(where: { $0.id == messageId && $0.sender == .agent }) == true {
            latest = messageId
        } else {
            latest = item.messages?.filter { m in
                m.sender == .agent && (Self.date(m.at).map { $0 <= date.addingTimeInterval(Self.deliveryTolerance) } ?? false)
            }.map(\.id).max()
        }
        guard let latest else { return }
        seen[item.id] = max(latest, seen[item.id] ?? 0)
    }

    /// After each fetch, with every item the app now holds. The first marks all as read. Every one
    /// marks what open items hold as read (they're in the inbox anyway, so only what the agent writes
    /// after an item closed is a "new reply"), and forgets items that are gone, so the store stays small.
    /// Items this device never saw open are left to hasUnread's closed_at rule.
    public mutating func update(with items: [ServerItem]) {
        for item in items where !seeded || item.state.isOpen { markSeen(item) }
        seeded = true
        let ids = Set(items.map(\.id))
        seen = seen.filter { ids.contains($0.key) }
        if let bad = Self.unparsable(items) { Self.report(bad) }
    }

    /// One line about timestamps that don't parse in this fetch, or nil if they all do.
    public static func unparsable(_ items: [ServerItem]) -> String? {
        var bad: [String] = []
        for item in items {
            if let c = item.closedAt, date(c) == nil { bad.append("closed_at \(c) (item \(item.id))") }
            for m in item.messages ?? [] where date(m.at) == nil { bad.append("at \(m.at) (message \(m.id))") }
        }
        guard let first = bad.first else { return nil }
        return "timestamps that don't parse: \(first)" + (bad.count > 1 ? " and \(bad.count - 1) more" : "")
    }

    // One formatter per format, shared: ISO8601DateFormatter is thread-safe, and making one per
    // call is slow.
    nonisolated(unsafe) private static let withMillis: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    nonisolated(unsafe) private static let withoutMillis: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    /// The server's timestamps: ISO 8601, normally with milliseconds.
    static func date(_ s: String) -> Date? {
        withMillis.date(from: s) ?? withoutMillis.date(from: s)
    }

    static func report(_ text: String) {
        #if canImport(os)
        Logger(subsystem: "uk.computerthings.herald", category: "replies").error("\(text, privacy: .public)")
        #else
        print("[replies] \(text)")
        #endif
    }
}
