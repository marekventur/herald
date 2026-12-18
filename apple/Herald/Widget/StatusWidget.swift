import AppIntents
import HeraldCore
import SwiftUI
import WidgetKit

// The Status widget: one status item an agent keeps up to date (docs/widgets.md). The human picks which one
// when they add the widget; with none picked it shows the most recently updated. Like the inbox widget it
// fetches and decrypts on the phone, and the server's widget push makes it fetch again after a post.

enum StatusWidgets {
    static let kind = HeraldWidgets.statusKind
}

// MARK: - Configuration

struct StatusEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Status"
    static let defaultQuery = StatusQuery()

    /// The item's server id, as a string.
    let id: String
    let title: String
    let agent: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(title)", subtitle: "\(agent)")
    }
}

struct StatusQuery: EntityQuery {
    func entities(for identifiers: [StatusEntity.ID]) async throws -> [StatusEntity] {
        // Every id gets an answer, dismissed or gone too: for one left out, iOS may forget the choice, and the
        // widget would show another status. `load` says what became of it.
        var known = await StatusProvider.statuses(fetch: false, closed: true)
        if !identifiers.allSatisfy({ id in known.contains { $0.id == id } }) {
            known = await StatusProvider.statuses(fetch: true, closed: true)
        }
        return identifiers.map { id in known.first { $0.id == id } ?? StatusEntity(id: id, title: "Status", agent: "") }
    }

    func suggestedEntities() async throws -> [StatusEntity] {
        await StatusProvider.statuses(fetch: true)
    }
}

struct SelectStatusIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Status"
    static let description = IntentDescription("Shows a status an agent keeps up to date.")

    @Parameter(title: "Status")
    var status: StatusEntity?

    init() {}
}

// MARK: - Data

struct StatusEntry: TimelineEntry {
    enum Content {
        case status(title: String, value: String?, widget: JSONValue?, isPrivate: Bool, link: URL?)
        /// Nothing to show yet, set up, gone or failed: one calm line under the title.
        case message(title: String, text: String)
    }

    let date: Date
    let content: Content
}

struct StatusProvider: AppIntentTimelineProvider {
    static let sample = StatusEntry(date: Date(), content: .status(
        title: "Sales today", value: "£148",
        widget: .object([
            "stack": .string("v"), "align": .string("start"), "spacing": .number(2),
            "children": .array([
                .object(["text": .string("Sales today"), "size": .number(13), "color": .string("secondary")]),
                .object(["text": .string("£148"), "size": .number(34), "weight": .string("bold")]),
                .object(["spacer": .bool(true)]),
                .object(["chart": .string("area"), "data": .array([20, 40, 35, 80, 148].map { .number($0) }),
                         "color": .string("orange"), "show": .array([.string("wide"), .string("large")])]),
            ]),
        ]),
        isPrivate: false, link: nil))

    func placeholder(in context: Context) -> StatusEntry { Self.sample }

    func snapshot(for configuration: SelectStatusIntent, in context: Context) async -> StatusEntry {
        context.isPreview ? Self.sample : await Self.load(configuration.status?.id)
    }

    func timeline(for configuration: SelectStatusIntent, in context: Context) async -> Timeline<StatusEntry> {
        let entry = await Self.load(configuration.status?.id)
        return Timeline(entries: [entry], policy: .after(Date().addingTimeInterval(InboxProvider.refreshInterval)))
    }

    /// The account's status items, newest first, for the widget's settings. `closed`: dismissed ones too.
    static func statuses(fetch: Bool, closed: Bool = false) async -> [StatusEntity] {
        guard let link = SetupStore.load() else { return [] }
        let client = HeraldClient(link)
        let inbox: Inbox? = fetch
            ? ((try? await InboxCache.standard.sync(client, for: link)) ?? InboxCache.standard.load(for: link)?.inbox)
            : InboxCache.standard.load(for: link)?.inbox
        return (inbox?.items ?? [])
            .map(client.decrypt)
            .filter { $0.content?.kind == .status && (closed || $0.server.state.isOpen) }
            .sorted { $0.server.updatedAt > $1.server.updatedAt }
            .map { StatusEntity(id: String($0.id), title: $0.content?.title ?? "Status", agent: $0.server.agent) }
    }

    static func load(_ id: String?) async -> StatusEntry {
        let now = Date()
        guard let link = SetupStore.load() else { return StatusEntry(date: now, content: .message(title: "Herald", text: "Open Herald to set up")) }
        let client = HeraldClient(link)
        let inbox: Inbox
        do {
            inbox = try await InboxCache.standard.sync(client, for: link)
        } catch {
            guard let cached = InboxCache.standard.load(for: link)?.inbox else {
                return StatusEntry(date: now, content: .message(title: "Herald", text: "Couldn't refresh"))
            }
            inbox = cached
        }
        let statuses = inbox.items.map(client.decrypt).filter { $0.content?.kind == .status }
        let picked = id.flatMap { id in statuses.first { String($0.id) == id } }
            ?? (id == nil ? statuses.filter { $0.server.state.isOpen }.max { $0.server.updatedAt < $1.server.updatedAt } : nil)
        guard let item = picked, let content = item.content else {
            return StatusEntry(date: now, content: .message(title: "Status", text: id == nil ? "No status yet" : "This status is gone"))
        }
        guard item.server.state.isOpen else {
            return StatusEntry(date: now, content: .message(title: content.isPrivate ? "Private item" : content.title, text: "Dismissed"))
        }
        let tap = content.links?.first.flatMap { URL(string: $0.url) }
        return StatusEntry(date: now, content: .status(title: content.title, value: content.value, widget: content.widget,
                                                       isPrivate: content.isPrivate, link: tap))
    }
}

// MARK: - Widget

/// Before iOS 26 (see the bundle). From iOS 26 the push-enabled one below owns the kind, and this one moves
/// to a kind of its own with no sizes.
struct HeraldStatusWidget: Widget {
    var body: some WidgetConfiguration {
        if #available(iOS 26.0, *) {
            Self.configuration(kind: StatusWidgets.kind + ".legacy", families: [])
        } else {
            Self.configuration(kind: StatusWidgets.kind, families: Self.families)
        }
    }

    static let families: [WidgetFamily] = [
        .systemSmall, .systemMedium, .systemLarge, .systemExtraLarge, .accessoryRectangular, .accessoryInline,
    ]

    static func configuration(kind: String, families: [WidgetFamily]) -> some WidgetConfiguration {
        AppIntentConfiguration(kind: kind, intent: SelectStatusIntent.self, provider: StatusProvider()) { entry in
            StatusWidgetView(entry: entry)
        }
        .configurationDisplayName("Herald Status")
        .description("A status an agent keeps up to date.")
        .supportedFamilies(families)
    }
}

/// With the inbox widget's push handler: a post to a status pokes the widgets (one token covers both).
@available(iOS 26.0, *)
struct HeraldPushStatusWidget: Widget {
    var body: some WidgetConfiguration {
        HeraldStatusWidget.configuration(kind: StatusWidgets.kind, families: HeraldStatusWidget.families)
            .pushHandler(HeraldWidgetPushHandler.self)
    }
}

struct StatusWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: StatusEntry

    var sizeClass: WidgetSizeClass {
        switch family {
        case .systemSmall: .small
        case .systemMedium: .wide
        default: .large
        }
    }

    var body: some View {
        content.containerBackground(background, for: .widget)
    }

    /// The tree's root background is the widget's (so iOS can take it away when the Home Screen is tinted).
    var background: AnyShapeStyle {
        if case .status(_, _, let widget?, _, _) = entry.content, family != .accessoryInline, family != .accessoryRectangular,
           let root = WidgetTree.resolve(widget, for: sizeClass), let color = WidgetStyle.color(root["background"]) {
            return AnyShapeStyle(color)
        }
        return AnyShapeStyle(.background)
    }

    @ViewBuilder
    var content: some View {
        switch entry.content {
        case .message(let title, let text):
            fallback(title: title, value: nil, note: text)
        case .status(let title, let value, let widget, let isPrivate, let link):
            Group {
                switch family {
                case .accessoryInline:
                    Text(verbatim: value.map { "\(title): \($0)" } ?? title)
                case .accessoryRectangular:
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title).font(.headline).lineLimit(1).widgetAccentable()
                        if let value { Text(value).font(.title3.weight(.semibold)).lineLimit(1) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                default:
                    if let tree = widget.flatMap({ WidgetTree.resolve($0, for: sizeClass) }) {
                        WidgetNodeView(node: tree, sizeClass: sizeClass, isRoot: true)
                    } else {
                        fallback(title: title, value: value, note: nil)
                    }
                }
            }
            .modifier(HiddenWhileLocked(on: isPrivate))
            .widgetURL(link)
        }
    }

    /// The title and the value, when there's no tree (or not for this size).
    @ViewBuilder
    func fallback(title: String, value: String?, note: String?) -> some View {
        switch family {
        case .accessoryInline:
            Text(verbatim: note.map { "\(title): \($0)" } ?? title)
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 1) {
                Text(title).font(.headline).lineLimit(1)
                Text(note ?? value ?? "").font(.subheadline).lineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        default:
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                Spacer(minLength: 0)
                if let value {
                    Text(value)
                        .font(.system(size: 34, weight: .bold))
                        .minimumScaleFactor(0.5)
                        .lineLimit(1)
                }
                if let note {
                    Text(note).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }
}
