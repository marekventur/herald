import Foundation
import HeraldCore
import UserNotifications

/// Takes delivered notifications away once they're no longer news: the item was dealt with (on any
/// device, or by its agent), opened somewhere, or is gone. The app runs it after each refresh, the
/// widget after each fetch (the server's widget push wakes it when something changed elsewhere), and
/// the app clears an item's notifications itself the moment the item is on screen.
enum NotificationCleanup {
    /// Every delivered notification about `itemId`, its alerts and its replies: it's on screen now.
    static func clear(itemId: Int) async {
        let center = UNUserNotificationCenter.current()
        let ids = await center.deliveredNotifications()
            .filter { (info($0)?["item_id"] as? Int) == itemId }
            .map(\.request.identifier)
        if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
    }

    /// Checks the delivered notifications against the server's items. `items` must be the full
    /// inbox (`GET /v1/inbox` without `since`): an item missing from it counts as gone, so a partial
    /// list would take away notifications for items that are still there. `askedAt` is when the inbox
    /// was requested (this device's clock, like the delivery dates): only notifications delivered
    /// before then are judged, since the inbox can't know about anything newer (a brand-new item
    /// would look gone, a snoozed item's re-alert would look still snoozed).
    static func sweep(_ items: [ServerItem], askedAt: Date) async {
        let byId = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let center = UNUserNotificationCenter.current()
        let cutoff = askedAt.addingTimeInterval(-snapshotMargin)
        var gone: [String] = []
        for n in await center.deliveredNotifications() where n.date < cutoff {
            guard let info = info(n) else { continue }
            if let listed = info["items"] as? [[String: Any]] {
                // A summary: over once every entry it lists is. Held replies are listed too (marked
                // `reply`), and those follow the reply rule.
                // A summary of more than it lists (it names the first 20) stays: the rest can't be checked.
                let entries = listed.compactMap { e in (e["id"] as? Int).map { (id: $0, reply: e["reply"] as? Bool == true) } }
                let count = info["summary"] as? Int ?? entries.count
                if !entries.isEmpty, count <= entries.count,
                   entries.allSatisfy({ over(byId[$0.id], reply: $0.reply, deliveredAt: n.date) }) {
                    gone.append(n.request.identifier)
                }
            } else if let id = info["item_id"] as? Int {
                if over(byId[id], reply: info["message"] as? Bool == true, deliveredAt: n.date) {
                    gone.append(n.request.identifier)
                }
            }
        }
        if !gone.isEmpty { center.removeDeliveredNotifications(withIdentifiers: gone) }
    }

    private static func info(_ n: UNNotification) -> [String: Any]? {
        n.request.content.userInfo["herald"] as? [String: Any]
    }

    /// An alert is over once the item isn't open any more (answered, done, dismissed, snoozed,
    /// expired); a reply stays until it's read, since replies usually come after the item closed.
    /// Either is over once the item was opened after it arrived, or deleted, or gone from the inbox
    /// (deleted, or closed so long ago that it's no longer listed).
    private static func over(_ item: ServerItem?, reply: Bool, deliveredAt: Date) -> Bool {
        guard let item else { return true }
        if item.state == .deleted || item.contentDeleted { return true }
        // seen_at is the server's clock, the delivery date the device's, so only a margin counts. A
        // reply's is wide (an unread reply cleared is the worse mistake); an alert's is a few seconds,
        // so opening the item elsewhere straight after it arrived still clears it.
        // For an alert, seen_at counts only if it's at or after the item's last change (both server
        // clock): it was seen as it is now, whatever the device's clock says.
        if let seen = item.seenAt.flatMap(date),
           seen >= deliveredAt.addingTimeInterval(reply ? replySkewMargin : alertSkewMargin),
           reply || date(item.updatedAt).map({ seen >= $0 }) ?? false { return true }
        return !reply && item.state != .open
    }

    /// How much later than a notification's delivery the server's seen_at must be to count.
    private static let replySkewMargin: TimeInterval = 120
    private static let alertSkewMargin: TimeInterval = 5
    /// Notifications delivered this close to the inbox request are left for the next sweep.
    private static let snapshotMargin: TimeInterval = 2

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoWhole = ISO8601DateFormatter()

    private static func date(_ s: String) -> Date? {
        isoFractional.date(from: s) ?? isoWhole.date(from: s)
    }
}
