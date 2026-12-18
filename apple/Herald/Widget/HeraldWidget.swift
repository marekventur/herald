import HeraldCore
import SwiftUI
import WidgetKit

// Read-only widgets: open items, in the app's order. The widget reads the setup link
// from the shared keychain group (as the notification extension does), fetches the
// inbox and decrypts it on the phone. Nothing is cached: each refresh fetches again.

@main
struct HeraldWidgetBundle: WidgetBundle {
    var body: some Widget {
        // WidgetKit has no if/else here, and a configuration can't take the push handler
        // conditionally. So from iOS 26 the push-enabled widget owns the kind, and this one moves to
        // a kind of its own with no sizes (it doesn't show up anywhere).
        HeraldInboxWidget()
        HeraldStatusWidget()
        if #available(iOS 26.0, *) {
            HeraldPushInboxWidget()
            HeraldPushStatusWidget()
        }
    }
}

/// The widget before iOS 26 (see the bundle).
struct HeraldInboxWidget: Widget {
    var body: some WidgetConfiguration {
        if #available(iOS 26.0, *) {
            Self.configuration(kind: HeraldWidgets.kind + ".legacy", families: [])
        } else {
            Self.configuration(kind: HeraldWidgets.kind, families: Self.families)
        }
    }

    static let families: [WidgetFamily] = [.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline]

    static func configuration(kind: String, families: [WidgetFamily]) -> some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: InboxProvider()) { entry in
            InboxWidgetView(entry: entry)
                .containerBackground(.background, for: .widget)
        }
        .configurationDisplayName("Herald")
        .description("What's waiting for you.")
        .supportedFamilies(families)
    }
}

/// From iOS 26 it also takes the server's "fetch again" pushes: the server sends a content-free
/// widget push whenever the inbox changes (low items and closes too, which send no alert), so the
/// widget fetches then instead of waiting for its next refresh.
@available(iOS 26.0, *)
struct HeraldPushInboxWidget: Widget {
    var body: some WidgetConfiguration {
        HeraldInboxWidget.configuration(kind: HeraldWidgets.kind, families: HeraldInboxWidget.families)
            .pushHandler(HeraldWidgetPushHandler.self)
    }
}

@available(iOS 26.0, *)
struct HeraldWidgetPushHandler: WidgetPushHandler {
    func pushTokenDidChange(_ pushInfo: WidgetPushInfo, widgets: [WidgetInfo]) {
        // Both widget kinds share this handler and its token: clear it only when neither is placed, not when
        // this call's own list is empty.
        Task {
            let placed = (try? await WidgetCenter.shared.currentConfigurations())
                .map { $0.contains { [HeraldWidgets.kind, HeraldWidgets.statusKind].contains($0.kind) } } ?? !widgets.isEmpty
            await HeraldWidgets.sendPushToken(placed ? pushInfo.token : nil)
        }
    }
}

// MARK: - Data

/// One open item as the widget shows it. Private items never carry their title.
struct WidgetRow: Identifiable {
    let id: Int
    let title: String
    let agent: String
    let priority: Priority

    var url: URL { HeraldWidgets.url(item: id) }
}

enum InboxSnapshot {
    /// `count` items waiting (unread replies, then open items, as in the app's inbox); `top` is the first few, in order.
    case items(count: Int, top: [WidgetRow])
    /// Not set up, or the fetch failed: one calm line instead.
    case message(String)
}

struct InboxEntry: TimelineEntry {
    let date: Date
    let snapshot: InboxSnapshot
    /// When the soonest Later item comes due, so the widget refreshes then.
    var nextDue: Date? = nil
}

struct InboxProvider: TimelineProvider {
    static let refreshInterval: TimeInterval = 15 * 60

    static let sample = InboxEntry(date: Date(), snapshot: .items(count: 3, top: [
        WidgetRow(id: 1, title: "Deploy build 41?", agent: "release", priority: .high),
        WidgetRow(id: 2, title: "Review the migration plan", agent: "claude", priority: .normal),
        WidgetRow(id: 3, title: "Backups verified", agent: "backupcheck", priority: .low),
    ]))

    func placeholder(in context: Context) -> InboxEntry {
        Self.sample
    }

    func getSnapshot(in context: Context, completion: @escaping (InboxEntry) -> Void) {
        if context.isPreview {
            completion(Self.sample)
            return
        }
        Task { completion(await Self.load()) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<InboxEntry>) -> Void) {
        Task {
            let entry = await Self.load()
            // Refresh early if a Later item comes due before the next regular refresh.
            var next = Date().addingTimeInterval(Self.refreshInterval)
            if let due = entry.nextDue, due < next { next = due.addingTimeInterval(5) }
            completion(Timeline(entries: [entry], policy: .after(next)))
        }
    }

    static func load() async -> InboxEntry {
        let setUp = InboxEntry(date: Date(), snapshot: .message("Open Herald to set up"))
        guard let link = SetupStore.load() else {
            InboxCache.standard.delete()
            return setUp
        }
        let client = HeraldClient(link)
        do {
            let asked = Date()
            let inbox = try await InboxCache.standard.sync(client, for: link)
            // A changed account key means the phone has to be set up again (the app says so too).
            if let fp = inbox.keyFingerprint, fp != client.key.fingerprint { return setUp }
            // Woken by the server's widget push when something changed elsewhere: notifications for
            // what was dealt with or opened on another device go too.
            await NotificationCleanup.sweep(inbox.items, askedAt: asked)
            // Like the app's inbox: scheduled and snoozed items stay out until their time.
            let now = Date()
            // Items sealed with a replaced key can't be read here; the app lists them apart.
            // Status items have widgets of their own.
            let all = inbox.items.filter { $0.state.isOpen && !$0.isStatus && !client.decrypt($0).isOldKey }
            let open = all.filter { (notifyDate($0) ?? now) <= now }.sorted(by: order)
            let nextDue = all.compactMap(notifyDate).filter { $0 > now }.min()
            // Like the app's inbox: closed items with an agent reply not yet read come first.
            let replies = SharedReplies.load()
            let replied = inbox.items
                .filter { replies?.hasUnread($0) == true && !$0.isStatus && !client.decrypt($0).isOldKey }
                .sorted { (ReplyTracker.latestAgentMessage($0) ?? 0) > (ReplyTracker.latestAgentMessage($1) ?? 0) }
            let top = (replied.map { row(client.decrypt($0), reply: true) } + open.map { row(client.decrypt($0)) }).prefix(3)
            return InboxEntry(date: now, snapshot: .items(count: replied.count + open.count, top: Array(top)), nextDue: nextDue)
        } catch let e as APIError where e.isUnauthorized {
            return setUp
        } catch {
            return InboxEntry(date: Date(), snapshot: .message("Couldn't refresh"))
        }
    }

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoWhole = ISO8601DateFormatter()

    /// When the item is due: the end of its snooze, or its notify_at.
    static func notifyDate(_ item: ServerItem) -> Date? {
        guard let s = item.state == .snoozed ? item.snoozeUntil : item.notifyAt else { return nil }
        return isoFractional.date(from: s) ?? isoWhole.date(from: s)
    }

    /// The app's order: priority (critical first), then most recently updated.
    static func order(_ a: ServerItem, _ b: ServerItem) -> Bool {
        let rank: [Priority: Int] = [.critical: 0, .high: 1, .normal: 2, .low: 3]
        let ra = rank[a.priority] ?? 2
        let rb = rank[b.priority] ?? 2
        if ra != rb { return ra < rb }
        return a.updatedAt > b.updatedAt
    }

    static func row(_ item: DecryptedItem, reply: Bool = false) -> WidgetRow {
        let title: String
        if let content = item.content {
            title = content.isPrivate ? "Private item" : content.title
        } else {
            title = item.error != nil ? "Can't decrypt" : "Content deleted"
        }
        let agent = reply ? "\(item.server.agent) replied" : item.server.agent
        return WidgetRow(id: item.id, title: title, agent: agent, priority: item.server.priority)
    }
}

// MARK: - Views

struct InboxWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: InboxEntry

    var body: some View {
        switch entry.snapshot {
        case .message(let text):
            MessageView(text: text, family: family)
        case .items(let count, let top):
            switch family {
            case .systemMedium:
                MediumView(count: count, top: top)
            case .accessoryCircular:
                CircularView(count: count)
            case .accessoryRectangular:
                RectangularView(count: count, top: top.first)
            case .accessoryInline:
                InlineView(count: count, top: top.first)
            default:
                SmallView(count: count, top: top.first)
            }
        }
    }
}

/// Count, then the top item's title and agent. Tapping opens that item.
struct SmallView: View {
    let count: Int
    let top: WidgetRow?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(verbatim: "\(count)")
                    .font(.system(size: 40, weight: .semibold, design: .rounded))
                Text("open")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if let top {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    PriorityMark(priority: top.priority)
                    Text(top.title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(3)
                }
                Text(top.agent)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            } else {
                AllClear()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(top?.url)
    }
}

/// The top three items, each a link to itself, and "+N more".
struct MediumView: View {
    let count: Int
    let top: [WidgetRow]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Herald")
                    .font(.caption.weight(.semibold))
                Spacer()
                Text(verbatim: "\(count) open")
                    .font(.caption)
            }
            .foregroundStyle(.secondary)
            if top.isEmpty {
                Spacer(minLength: 0)
                AllClear()
                Spacer(minLength: 0)
            } else {
                ForEach(top) { row in
                    Link(destination: row.url) {
                        HStack(alignment: .firstTextBaseline, spacing: 4) {
                            PriorityMark(priority: row.priority)
                            Text(row.title)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                            Spacer(minLength: 6)
                            Text(row.agent)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
                Spacer(minLength: 0)
                if count > top.count {
                    Text(verbatim: "+\(count - top.count) more")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct CircularView: View {
    let count: Int

    var body: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 0) {
                Text(verbatim: "\(count)")
                    .font(.title2.weight(.semibold))
                Text("open")
                    .font(.caption2)
            }
        }
        .widgetAccentable()
    }
}

struct RectangularView: View {
    let count: Int
    let top: WidgetRow?

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(verbatim: "\(count) open")
                .font(.headline)
                .widgetAccentable()
            Text(top?.title ?? "All clear")
                .font(.subheadline)
                .lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(top?.url)
    }
}

/// "3 open · Deploy build 41?"
struct InlineView: View {
    let count: Int
    let top: WidgetRow?

    var body: some View {
        if let top {
            Text(verbatim: "\(count) open · \(top.title)")
                .widgetURL(top.url)
        } else {
            Text("Herald: all clear")
        }
    }
}

/// "Open Herald to set up" / "Couldn't refresh", sized to the family.
struct MessageView: View {
    let text: String
    let family: WidgetFamily

    var body: some View {
        switch family {
        case .accessoryInline:
            Text(verbatim: "Herald: \(text)")
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: "tray")
                    .font(.title3)
            }
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 1) {
                Text("Herald")
                    .font(.headline)
                Text(text)
                    .font(.subheadline)
                    .lineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        default:
            VStack(alignment: .leading, spacing: 6) {
                Text("Herald")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Image(systemName: "tray")
                    .font(.title2)
                    .foregroundStyle(.secondary)
                Text(text)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }
}

struct AllClear: View {
    var body: some View {
        Label("All clear", systemImage: "checkmark.circle")
            .font(.subheadline)
            .foregroundStyle(.secondary)
    }
}

/// Like the app's: a mark for high and critical items, nothing for normal and low.
struct PriorityMark: View {
    let priority: Priority

    var body: some View {
        switch priority {
        case .critical:
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(.red)
                .accessibilityLabel("Critical")
        case .high:
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(.orange)
                .accessibilityLabel("High priority")
        default:
            EmptyView()
        }
    }
}
