import AVFoundation
import HeraldCore
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// The first-run screen. The phone scans a QR code; the Mac has no camera, so it gets its own.
struct SetupView: View {
    var body: some View {
        #if os(macOS)
        MacSetupView()
        #else
        PhoneSetupView()
        #endif
    }
}

#if os(iOS)
struct PhoneSetupView: View {
    @EnvironmentObject private var model: AppModel
    @State private var pasted = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("On the computer where your agents run:")
                    Text("herald device add \"My iPhone\"").font(.system(.body, design: .monospaced))
                    Text("Then scan the QR code it shows with the Camera app, and open it in Herald.")
                } header: {
                    Text("Set up")
                }
                Section {
                    Button("Paste setup link") {
                        if let text = Clipboard.string { model.requestPairing(text) }
                    }
                    TextField("herald://pair?…", text: $pasted, axis: .vertical)
                        .noAutocapitalization()
                        .autocorrectionDisabled()
                        .font(.system(.footnote, design: .monospaced))
                    Button("Use this link") { model.requestPairing(pasted) }
                        .disabled(pasted.isEmpty)
                } header: {
                    Text("Or paste the link")
                }
                if let error = model.error {
                    Section { Text(error).foregroundStyle(.red) }
                }
                Section {
                    Text("Everything you see here is end-to-end encrypted: the server only relays ciphertext. The link carries the key, so treat it like a password.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Herald")
        }
    }
}
#endif

#if os(macOS)
/// Setting up the Mac. No camera, so no QR code: `--show-link` makes the CLI print the setup link,
/// and the user either clicks it in the terminal or copies it and pastes it here. Clicking works over
/// SSH too: the terminal on this Mac is what follows the link, and the herald:// scheme opens Herald.
/// Either way the link goes through `requestPairing`, so the confirmation sheet comes first.
struct MacSetupView: View {
    @EnvironmentObject private var model: AppModel
    @State private var copied = false
    @State private var copiedReset: Task<Void, Never>?

    static let command = "herald device add \"My Mac\" --show-link"

    var body: some View {
        GeometryReader { geo in
            ScrollView {
                VStack(spacing: 28) {
                    header
                    VStack(alignment: .leading, spacing: 20) {
                        step(1, "On the computer where your agents run, open a terminal and run:") {
                            commandBox
                        }
                        step(2, "It prints a setup link. Click it to open it in Herald, or copy it and paste it here.") {
                            pasteButton
                        }
                    }
                    if let error = model.error {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                            .font(.callout)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    Divider()
                    security
                }
                .frame(maxWidth: 420)
                .padding(32)
                .frame(maxWidth: .infinity, minHeight: geo.size.height)
            }
        }
    }

    private var header: some View {
        VStack(spacing: 10) {
            Image(nsImage: NSApplication.shared.applicationIconImage)
                .resizable()
                .interpolation(.high)
                .frame(width: 80, height: 80)
                .accessibilityHidden(true)
            Text("Set up Herald on this Mac")
                .font(.title2.weight(.semibold))
                .multilineTextAlignment(.center)
            Text("Your agents' questions, to-dos and notices, here and in the menu bar.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func step<Content: View>(_ n: Int, _ text: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text("\(n)")
                .font(.callout.weight(.semibold).monospacedDigit())
                .foregroundStyle(.white)
                .frame(width: 20, height: 20)
                .background(Circle().fill(Color.accentColor))
                .accessibilityLabel("Step \(n)")
            VStack(alignment: .leading, spacing: 10) {
                Text(text)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 1)
                content()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var commandBox: some View {
        HStack(spacing: 8) {
            Text(Self.command)
                .font(.system(.callout, design: .monospaced))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                Clipboard.copy(Self.command)
                copied = true
                copiedReset?.cancel()
                copiedReset = Task {
                    try? await Task.sleep(for: .seconds(2))
                    if !Task.isCancelled { copied = false }
                }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .frame(width: 16)
            }
            .buttonStyle(.borderless)
            .help("Copy command")
            .accessibilityLabel(copied ? "Copied" : "Copy command")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 6).fill(Color.bubbleBackground))
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.primary.opacity(0.1)))
    }

    /// One action: read the clipboard and validate it. A wrong or empty clipboard says why below.
    private var pasteButton: some View {
        Button {
            let text = Clipboard.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if text.isEmpty {
                model.error = "The clipboard is empty. Copy the herald://pair link from the terminal first."
            } else {
                model.requestPairing(text)
            }
        } label: {
            Label("Paste Setup Link", systemImage: "doc.on.clipboard")
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .keyboardShortcut(.defaultAction)
    }

    private var security: some View {
        Label {
            Text("End-to-end encrypted: the server only relays ciphertext. The setup link carries your account key, so treat it like a password.")
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            Image(systemName: "lock.fill")
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
#endif

/// Where the inbox's navigation stack can go.
enum Route: Hashable {
    case item(Int)
    case history
    case later
}

/// Open items under one heading: the agent's `group`, or none.
struct InboxSection: Identifiable {
    let title: String?
    let items: [DecryptedItem]
    var id: String { title ?? "" }

    /// Ungrouped items first, then each group in the order its first item comes.
    static func make(_ items: [DecryptedItem]) -> [InboxSection] {
        var order: [String?] = []
        var byGroup: [String?: [DecryptedItem]] = [:]
        for item in items {
            let g = item.content?.group
            if byGroup[g] == nil { order.append(g) }
            byGroup[g, default: []].append(item)
        }
        let sorted = order.filter { $0 == nil } + order.filter { $0 != nil }
        return sorted.map { InboxSection(title: $0, items: byGroup[$0] ?? []) }
    }
}

/// The inbox. The phone navigates in one stack; the Mac shows the list and the selected item side by side.
struct InboxView: View {
    var body: some View {
        #if os(macOS)
        MacInboxView()
        #else
        PhoneInboxView()
        #endif
    }
}

/// The inbox's rows: replies, the open items by group, old-key items and the Later row.
/// Shared by the phone's stack and the Mac's list column.
struct InboxRows: View {
    @EnvironmentObject private var model: AppModel

    /// Swipe left: notices dismiss (a full swipe does it), to-dos are marked done.
    /// Questions need an answer, so they have no swipe action.
    @ViewBuilder
    private func swipeActions(_ item: DecryptedItem) -> some View {
        switch item.content?.kind {
        case .notice:
            Button("Dismiss", systemImage: "xmark") { Task { await model.act(.dismiss, item) } }
                .tint(.gray)
        case .todo:
            Button("Done", systemImage: "checkmark") { Task { await model.act(.done, item) } }
                .tint(.green)
        case nil:
            Button("Dismiss", systemImage: "xmark") { Task { await model.act(.dismiss, item) } }
                .tint(.gray)
        default:
            EmptyView()
        }
    }

    var body: some View {
        if let error = model.error {
            ErrorLine(text: error)
        }
        if !model.replyItems.isEmpty {
            // Closed items the agent wrote under since: until they're opened.
            Section {
                ForEach(model.replyItems) { item in
                    ItemRowLink(id: item.id) { ItemRow(item: item, inHistory: true) }
                }
            } header: {
                Label("New replies", systemImage: "bubble.left.fill")
            }
        }
        ForEach(InboxSection.make(model.openItems)) { section in
            Section {
                ForEach(section.items) { item in
                    InboxRow(item: item)
                        .swipeActions(edge: .trailing, allowsFullSwipe: true) { swipeActions(item) }
                        .selectionTag(item.id)
                }
            } header: {
                if let title = section.title { Text(title) }
            }
        }
        if !model.oldKeyItems.isEmpty {
            Section {
                ForEach(model.oldKeyItems) { item in
                    InboxRow(item: item)
                        .swipeActions(edge: .trailing, allowsFullSwipe: true) { swipeActions(item) }
                        .selectionTag(item.id)
                }
                Button("Dismiss all \(model.oldKeyItems.count)") { Task { await model.dismissOldKeyItems() } }
            } header: {
                Text("Sealed with your old key")
            } footer: {
                Text("These came before the account key was changed, so this \(ThisDevice.noun) can't read them. "
                     + "If they still matter, their agent sends them again as new items.")
            }
        }
        if !model.laterItems.isEmpty {
            // Its own section, headed like the groups, so it doesn't read as the last group's item.
            Section {
                #if os(macOS)
                Button { model.macList = .later } label: { laterSummary }
                    .buttonStyle(.plain)
                #else
                NavigationLink(value: Route.later) { laterSummary }
                #endif
            } header: {
                Text("Later")
            }
        }
    }

    private var laterSummary: some View {
        HStack {
            Label(model.laterItems.count == 1 ? "1 scheduled" : "\(model.laterItems.count) scheduled",
                  systemImage: "clock")
                .foregroundStyle(.secondary)
            Spacer()
            if let next = model.laterItems.first.flatMap(AppModel.laterDate) {
                Text("next \(next.formatted(.dateTime.weekday(.abbreviated).hour().minute()))")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .contentShape(Rectangle())
    }
}

/// "All clear", or a spinner while the first fetch runs.
private struct InboxEmptyState: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        if model.openItems.isEmpty && model.laterItems.isEmpty && model.replyItems.isEmpty {
            if model.loading {
                ProgressView()
            } else {
                ContentUnavailableView("All clear", systemImage: "checkmark.circle",
                                       description: Text("Nothing is waiting for you."))
            }
        }
    }
}

/// A row that opens an item: a navigation link on the phone; on the Mac a row the list selects.
struct ItemRowLink<RowLabel: View>: View {
    let id: Int
    @ViewBuilder let label: () -> RowLabel

    var body: some View {
        #if os(macOS)
        label().selectionTag(id)
        #else
        NavigationLink(value: Route.item(id)) { label() }
        #endif
    }
}

extension View {
    /// The Mac's lists select items by id; the phone's push them instead, so it has no tags.
    @ViewBuilder func selectionTag(_ id: Int) -> some View {
        #if os(macOS)
        tag(id)
        #else
        self
        #endif
    }
}

#if os(iOS)
struct PhoneInboxView: View {
    @EnvironmentObject private var model: AppModel
    @State private var showSettings = false

    var body: some View {
        NavigationStack(path: $model.path) {
            List {
                InboxRows()
            }
            .listStyle(.plain)
            .overlay { InboxEmptyState() }
            .navigationTitle("Inbox") // shown only as the back button's label
            .inlineNavigationTitle()
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .item(let id): ItemDetailView(itemId: id)
                case .history: HistoryView()
                case .later: LaterView()
                }
            }
            .refreshable { await model.refresh() }
            .toolbar {
                // The title says whether the list is current, without moving the list:
                // a small spinner while refreshing, a grey line if it couldn't.
                ToolbarItem(placement: .principal) { InboxTitle() }
                ToolbarItem(placement: .leadingBar) {
                    NavigationLink(value: Route.history) {
                        Image(systemName: "clock.arrow.circlepath")
                    }
                    .accessibilityLabel("History")
                }
                ToolbarItem(placement: .trailingBar) {
                    Button { showSettings = true } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                }
            }
            .sheet(isPresented: $showSettings) { SettingsView() }
            .task { await model.refresh() }
        }
        .overlay(alignment: .bottom) {
            if let offer = model.undoOffer {
                UndoToast(offer: offer)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: model.undoOffer?.id)
    }
}
#endif

#if os(macOS)
/// The Mac: the list on the left (Inbox, Later or History, switched above it), the selected item on the right.
struct MacInboxView: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        NavigationSplitView {
            listColumn
                .navigationSplitViewColumnWidth(min: 280, ideal: 340, max: 480)
        } detail: {
            if let id = model.selection {
                // A fresh view per item, so one item's answer field or busy state never shows on another.
                ItemDetailView(itemId: id).id(id)
            } else {
                ContentUnavailableView("No item selected", systemImage: "tray")
            }
        }
        .navigationTitle(model.macList.title)
        .navigationSubtitle(staleLine)
        .sheet(isPresented: $model.showSettings) {
            SettingsView().frame(minWidth: 440, minHeight: 420)
        }
        .task { await model.refresh() }
    }

    /// The window's subtitle says when the list couldn't be refreshed: "Not updated since 17:26".
    private var staleLine: String {
        guard let since = model.staleSince else { return "" }
        return "Not updated since \(since.formatted(date: .omitted, time: .shortened))"
    }

    private var listColumn: some View {
        Group {
            switch model.macList {
            case .inbox:
                List(selection: $model.selection) { InboxRows() }
                    .listStyle(.plain)
                    .overlay { InboxEmptyState() }
            case .later:
                LaterView()
            case .history:
                HistoryView()
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            Picker("Show", selection: $model.macList) {
                ForEach(AppModel.MacList.allCases) { list in
                    Text(list == .later && !model.laterItems.isEmpty ? "Later (\(model.laterItems.count))" : list.title)
                        .tag(list)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .onChange(of: model.macList) { _, list in
                if let s = model.selection, !model.items(in: list).contains(where: { $0.id == s }) {
                    model.selection = nil
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
        }
        .overlay(alignment: .bottom) {
            if let offer = model.undoOffer {
                UndoToast(offer: offer)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: model.undoOffer?.id)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if model.loading {
                    ProgressView().controlSize(.small)
                } else {
                    Button { Task { await model.refresh() } } label: { Image(systemName: "arrow.clockwise") }
                        .help("Refresh")
                        .accessibilityLabel("Refresh")
                }
                Button { model.showSettings = true } label: { Image(systemName: "gearshape") }
                    .help("Settings")
                    .accessibilityLabel("Settings")
            }
        }
    }
}
#endif

/// One open item in the inbox. Tapping the row always opens the details. Beside it:
/// - an item with exactly one web link gets an open-link button;
/// - a notice gets a check mark that dismisses it in place.
struct InboxRow: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.openURL) private var openURL
    let item: DecryptedItem

    /// The item's only link, if it has exactly one and it's http(s).
    private var link: URL? {
        guard let links = item.content?.links, links.count == 1, let url = URL(string: links[0].url),
              SafeLink.allowed(url) else { return nil }
        return url
    }

    var body: some View {
        HStack(spacing: 0) {
            row
                .alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] }
            if let url = link {
                Button { openURL(url) } label: {
                    Image(systemName: "arrow.up.forward.square").font(.title2).foregroundStyle(.tint)
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Open \(url.host ?? "link")")
            }
            if item.content?.kind == .notice {
                Button { Task { await model.act(.dismiss, item) } } label: {
                    Image(systemName: "checkmark.circle").font(.title2).foregroundStyle(.tint)
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Dismiss")
            }
        }
    }

    @ViewBuilder private var row: some View {
        #if os(macOS)
        // The list selects the row (InboxRows tags it); the detail column shows it.
        ItemRow(item: item, linkHost: link?.host).frame(maxWidth: .infinity, alignment: .leading)
        #else
        NavigationLink(value: Route.item(item.id)) { ItemRow(item: item, linkHost: link?.host) }
        #endif
    }
}

/// Open items with a future notify_at: not pushed yet, listed here until their time.
struct LaterView: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        SelectableList {
            ForEach(model.laterItems) { item in
                ItemRowLink(id: item.id) { ItemRow(item: item, later: true) }
            }
        }
        .listStyle(.plain)
        .overlay {
            if model.laterItems.isEmpty && !model.loading {
                ContentUnavailableView("Nothing scheduled", systemImage: "calendar",
                                       description: Text("Items an agent schedules for later wait here until their time."))
            }
        }
        .navigationTitle("Later")
        .inlineNavigationTitle()
        .refreshable { await model.refresh() }
    }
}

/// Closed items: answered, done, dismissed, expired. Newest first.
struct HistoryView: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        let items = model.historyItems
        SelectableList {
            ForEach(items) { item in
                ItemRowLink(id: item.id) { ItemRow(item: item, inHistory: true) }
            }
        }
        .listStyle(.plain)
        .overlay {
            if items.isEmpty && !model.loading {
                ContentUnavailableView("No history yet", systemImage: "clock",
                                       description: Text("Items you answer, finish or dismiss show up here."))
            }
        }
        .navigationTitle("History")
        .inlineNavigationTitle()
        .refreshable { await model.refresh() }
    }
}

/// A list of items: on the Mac it selects into the detail column; on the phone its rows push.
struct SelectableList<Content: View>: View {
    @EnvironmentObject private var model: AppModel
    @ViewBuilder let content: () -> Content

    var body: some View {
        #if os(macOS)
        List(selection: $model.selection) { content() }
        #else
        List { content() }
        #endif
    }
}

struct ItemRow: View {
    let item: DecryptedItem
    var inHistory = false
    var later = false
    var linkHost: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if !inHistory { PriorityMarker(priority: item.server.priority) }
                Text(ItemText.title(item))
                    .font(.body.weight(inHistory ? .regular : .semibold))
                    .foregroundStyle(inHistory ? .secondary : .primary)
                    .lineLimit(2)
            }
            HStack(spacing: 8) {
                caption
                    .lineLimit(1)
                    .layoutPriority(0)
                Spacer(minLength: 0)
                // The caption truncates first; the state or due date stays whole, on one line.
                Group {
                    if inHistory {
                        Text(ItemText.stateWord(item.server.state))
                    } else if let due = item.content?.due {
                        DueLabel(due: due, isOpen: true, compact: true)
                    }
                }
                .lineLimit(1)
                .fixedSize()
                .layoutPriority(1)
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }

    private var caption: Text {
        var text = Text(item.server.agent)
        // In the inbox the group is the section header; elsewhere it goes in the caption.
        if inHistory || later, let group = item.content?.group { text = text + Text(verbatim: " · \(group)") }
        if later, let date = AppModel.laterDate(item) {
            text = text + Text(verbatim: " · ")
                + Text(date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute()))
        } else {
            let stamp = inHistory ? (item.server.closedAt ?? item.server.updatedAt) : item.server.createdAt
            if let date = HeraldDate.parse(stamp) {
                text = text + Text(verbatim: " · ") + Text(date, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
            }
        }
        if let linkHost { text = text + Text(verbatim: " · \(linkHost)") }
        if !item.messages.isEmpty {
            text = text + Text(verbatim: " · ") + Text(Image(systemName: "bubble.left.and.bubble.right")) + Text(verbatim: " \(item.messages.count)")
        }
        if item.server.state == .snoozed {
            text = text + Text(verbatim: " · ") + Text(Image(systemName: "moon.zzz"))
        }
        return text
    }
}

struct ItemDetailView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    let itemId: Int
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var message = ""
    /// The device (so the account) this view's draft belongs to; see onDisappear.
    @State private var draftDevice: UUID?
    @State private var sending = false
    @State private var busy = false

    var item: DecryptedItem? { model.items.first { $0.id == itemId } }

    var body: some View {
        if let item {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    header(item)
                    if let body = item.content?.body, !body.isEmpty {
                        Text(markdown(body))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    ForEach(item.content?.images ?? [], id: \.id) { image in
                        ItemImageView(item: item, image: image)
                    }
                    if let links = item.content?.links, !links.isEmpty {
                        linkList(links)
                    }
                    if item.server.state.isOpen, let content = item.content {
                        answerControls(item, content)
                            .disabled(busy)
                    }
                    if !item.messages.isEmpty {
                        ThreadView(item: item)
                    }
                    if let error = model.error {
                        ErrorLine(text: error)
                    }
                }
                .padding()
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .dismissKeyboardOnScroll()
            .defaultScrollAnchor(item.messages.isEmpty ? .top : .bottom)
            // Replies count as read only while this is really on screen.
            .onAppear { if scenePhase == .active { model.markRepliesSeen(itemId) } }
            .onChange(of: item.messages.count) { if scenePhase == .active { model.markRepliesSeen(itemId) } }
            // A re-alert of the item already on screen: seen again (acknowledges a critical repeat).
            .onChange(of: item.server.updatedAt) { if scenePhase == .active { model.markRepliesSeen(itemId) } }
            .onChange(of: scenePhase) { _, phase in if phase == .active { model.markRepliesSeen(itemId) } }
            .safeAreaInset(edge: .bottom) { bottomPanel(item) }
            #if os(macOS)
            // Selecting another item replaces this view: keep what was typed, in memory, for when it's back.
            .onAppear {
                draftDevice = model.link?.deviceId
                text = model.drafts[itemId]?.answer ?? ""
                message = model.drafts[itemId]?.message ?? ""
            }
            .onDisappear {
                // Not after a reset or a new pairing: the draft was typed under the previous account.
                guard draftDevice != nil, model.link?.deviceId == draftDevice else { return }
                if text.isEmpty && message.isEmpty {
                    model.drafts[itemId] = nil
                } else {
                    model.drafts[itemId] = AppModel.Draft(answer: text, message: message)
                }
            }
            #endif
            .environment(\.openURL, SafeLink.action)
            .inlineNavigationTitle()
            .toolbar {
                if busy {
                    ToolbarItem(placement: .trailingBar) { ProgressView() }
                }
            }
        } else if model.loading {
            // Opened from a widget before the first fetch finished.
            ProgressView()
        } else {
            ContentUnavailableView("This item is gone", systemImage: "tray")
        }
    }

    // MARK: Parts

    @ViewBuilder
    private func header(_ item: DecryptedItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                PriorityMarker(priority: item.server.priority)
                Text(ItemText.title(item))
                    .font(.title2.bold())
                    .textSelection(.enabled)
            }
            meta(item)
                .font(.subheadline)
                .foregroundStyle(.secondary)
            if let due = item.content?.due {
                DueLabel(due: due, isOpen: item.server.state.isOpen)
                    .font(.subheadline)
            }
            if let line = statusLine(item) {
                line
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            if let error = item.error {
                Label(item.isOldKey
                      ? "Sealed with the account key you replaced, so this \(ThisDevice.noun) can't read it. Dismiss it; if it still matters, its agent sends it again."
                      : "Can't decrypt: \(String(describing: error))",
                      systemImage: "lock.trianglebadge.exclamationmark")
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
        }
    }

    /// "agent · group · 2 hours ago"
    private func meta(_ item: DecryptedItem) -> Text {
        var text = Text(item.server.agent)
        if let group = item.content?.group { text = text + Text(verbatim: " · \(group)") }
        if let date = HeraldDate.parse(item.server.createdAt) {
            text = text + Text(verbatim: " · ") + Text(date, format: .relative(presentation: .named))
        }
        return text
    }

    /// One quiet line for anything that isn't simply open: "Answered: Move to 24 · 2 hours ago", "Done", "Snoozed until …".
    private func statusLine(_ item: DecryptedItem) -> Text? {
        let state = item.server.state
        if state == .open { return nil }
        if state == .snoozed {
            guard let until = HeraldDate.parse(item.server.snoozeUntil) else { return Text("Snoozed") }
            return Text("Snoozed until ") + Text(until, format: .dateTime.weekday(.abbreviated).hour().minute())
        }
        var text = Text(ItemText.stateWord(state))
        if state == .answered, let answer = item.answer, let shown = answer.optionLabel ?? answer.text {
            text = text + Text(verbatim: ": ") + Text(shown).foregroundColor(.primary)
        }
        if item.server.closedBy == "agent" { text = text + Text(" by \(item.server.agent)") }
        if let date = HeraldDate.parse(item.server.closedAt) {
            text = text + Text(verbatim: " · ") + Text(date, format: .relative(presentation: .named))
        }
        return text
    }

    private func linkList(_ links: [ItemLink]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(links, id: \.url) { link in
                if let url = URL(string: link.url), SafeLink.allowed(url) {
                    Link(destination: url) {
                        Label(link.label, systemImage: "link")
                            .multilineTextAlignment(.leading)
                    }
                } else {
                    Label(link.label, systemImage: "link")
                        .foregroundStyle(.secondary)
                        .accessibilityHint("This kind of link isn't opened from Herald")
                }
            }
        }
        .font(.subheadline)
    }

    @ViewBuilder
    private func answerControls(_ item: DecryptedItem, _ content: ItemContent) -> some View {
        let options = content.options ?? []
        VStack(alignment: .leading, spacing: 10) {
            ForEach(options, id: \.id) { option in
                OptionButton(label: option.label, recommended: option.recommended == true) {
                    close { await answering { await model.answer(item, optionId: option.id) } }
                }
            }
            if content.allowText {
                HStack(alignment: .bottom, spacing: 8) {
                    TextField(options.isEmpty ? "Your answer" : "Or write an answer", text: $text, axis: .vertical)
                        .lineLimit(1...6)
                        .textFieldStyle(.roundedBorder)
                        .sendsOnReturn { sendAnswer(item) }
                    Button { sendAnswer(item) } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.title2)
                    }
                    .accessibilityLabel("Send")
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    // Return can call these two while their button is disabled, so they check for themselves.

    private func sendAnswer(_ item: DecryptedItem) {
        let reply = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !busy, !reply.isEmpty else { return }
        close { await answering { await model.answer(item, text: reply) } }
    }

    private func sendMessage(_ item: DecryptedItem) {
        let typed = message
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sending, !text.isEmpty else { return }
        sending = true
        // Cleared before sending, so a follow-up typed meanwhile is kept. If the send fails, it goes back above that.
        message = ""
        let restored = { (now: String) in now.isEmpty ? typed : typed + "\n" + now }
        #if os(macOS)
        let device = model.link?.deviceId
        model.drafts[itemId]?.message = ""
        #endif
        Task {
            if await !model.sendMessage(text, item) {
                message = restored(message)
                #if os(macOS)
                // The view may already be gone (another item selected while the send was slow): its draft too.
                if model.link?.deviceId == device {
                    var draft = model.drafts[itemId] ?? AppModel.Draft(answer: "", message: "")
                    draft.message = restored(draft.message)
                    model.drafts[itemId] = draft
                }
                #endif
            }
            sending = false
        }
    }

    /// Write to the agent under this item. Works on closed items too.
    /// One panel at the bottom: the message field, and under it Done, Snooze and Dismiss while the item is open.
    @ViewBuilder
    private func bottomPanel(_ item: DecryptedItem) -> some View {
        // An open question with a free-text answer already has a field: don't offer a second one.
        let answersInText = item.server.state.isOpen && item.content?.kind == .question && item.content?.allowText == true
        let canMessage = item.content != nil && !item.server.contentDeleted && !answersInText
        let actions = item.server.state.isOpen ? item.content : nil
        let unreadableOpen = item.server.state.isOpen && item.content == nil
        if canMessage || actions != nil || unreadableOpen {
            VStack(spacing: 6) {
                if canMessage { composer(item) }
                if let content = actions { actionRow(item, content) }
                if unreadableOpen {
                    Button { close { await model.act(.dismiss, item) } } label: { actionLabel("Dismiss", "xmark") }
                        .buttonStyle(.plain)
                        .disabled(busy)
                }
            }
            .padding(8)
            .panelBackground()
            .padding(.horizontal, 10)
            .padding(.bottom, 4)
        }
    }

    private func composer(_ item: DecryptedItem) -> some View {
        let empty = message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack(alignment: .bottom, spacing: 8) {
            TextField("Message \(item.server.agent)", text: $message, axis: .vertical)
                .lineLimit(1...5)
                .textFieldStyle(.plain)
                .frame(minHeight: 32)
                .sendsOnReturn { sendMessage(item) }
            Button { sendMessage(item) } label: {
                Image(systemName: "arrow.up")
                    .font(.body.weight(.bold))
                    .foregroundStyle(.white)
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(empty || sending ? Color.mutedControl : Color.accentColor))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Send message")
            .disabled(sending || empty)
        }
        .padding(.leading, 14)
        .padding([.trailing, .vertical], 4)
        .background(Color.fieldFill, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    }

    private func actionRow(_ item: DecryptedItem, _ content: ItemContent) -> some View {
        HStack(spacing: 0) {
            if content.kind == .todo {
                Button { close { await model.act(.done, item) } } label: {
                    actionLabel("Done", "checkmark").foregroundStyle(.green)
                }
            }
            Menu {
                Button("30 minutes") { close { await model.snooze(item, for: "30m") } }
                Button("2 hours") { close { await model.snooze(item, for: "2h") } }
                Button("Tomorrow") { close { await model.snooze(item, for: "1d") } }
            } label: {
                actionLabel("Snooze", "moon.zzz")
            }
            Button { close { await model.act(.dismiss, item) } } label: {
                actionLabel("Dismiss", "xmark")
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .disabled(busy)
    }

    private func actionLabel(_ title: String, _ symbol: String) -> some View {
        VStack(spacing: 3) {
            Image(systemName: symbol).font(.title3.weight(.medium)).frame(height: 24)
            Text(title).font(.caption.weight(.medium))
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }

    private func run(_ work: @escaping () async -> Void) {
        busy = true
        Task {
            await work()
            busy = false
        }
    }

    /// Answer, done, dismiss or snooze: once the server has it, go back to the list.
    /// On failure stay here, where the error shows.
    /// On the Mac the list stays beside this, and the model moves the selection on instead
    /// (a dismiss there would close the window).
    /// A sent answer is gone from the field (and so from the Mac's draft): Undo or a re-opened question
    /// mustn't come back pre-filled with it, one click from sending it twice.
    private func answering(_ send: () async -> Bool) async -> Bool {
        // Cleared before sending: on the Mac a successful answer moves the selection, which replaces
        // this view (and saves its draft) before `send` returns. Put back if the answer fails.
        let typed = text
        text = ""
        #if os(macOS)
        model.drafts[itemId]?.answer = ""
        #endif
        let ok = await send()
        if !ok, !typed.isEmpty {
            if text.isEmpty { text = typed }
            #if os(macOS)
            // The view may already be gone (another item selected while the send was slow): keep the
            // text in its draft, so it's there when the item is selected again.
            var draft = model.drafts[itemId] ?? AppModel.Draft(answer: "", message: "")
            if draft.answer.isEmpty {
                draft.answer = typed
                model.drafts[itemId] = draft
            }
            #endif
        }
        return ok
    }

    private func close(_ work: @escaping () async -> Bool) {
        busy = true
        Task {
            let ok = await work()
            busy = false
            #if os(iOS)
            if ok { dismiss() }
            #endif
        }
    }

    private func markdown(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(text)
    }
}

/// The conversation under an item: the human on the right, the agent on the left.
private struct ThreadView: View {
    let item: DecryptedItem

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Divider()
            ForEach(item.messages) { m in
                HStack {
                    if m.sender == .human { Spacer(minLength: 48) }
                    Text(m.text.map { (try? AttributedString(markdown: $0, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString($0) }
                         ?? AttributedString("Can't decrypt this message"))
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .foregroundStyle(m.sender == .human ? Color.white : Color.primary)
                        .background(m.sender == .human ? Color.accentColor : Color.bubbleBackground,
                                    in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    if m.sender == .agent { Spacer(minLength: 48) }
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(m.sender == .human ? "You" : item.server.agent)
            }
            if let status { status.font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .trailing) }
        }
    }

    /// Under your last message, while the agent hasn't answered it: "Sent", then "<agent> is on it…" once it picked it up.
    private var status: Text? {
        guard let last = item.messages.last, last.sender == .human else { return nil }
        return last.server.seen == true ? Text("\(item.server.agent) is on it…") : Text("Sent")
    }
}

// MARK: - Small view helpers

private struct OptionButton: View {
    let label: String
    let recommended: Bool
    let action: () -> Void

    var body: some View {
        if recommended {
            button.buttonStyle(.borderedProminent)
        } else {
            button.buttonStyle(.bordered)
        }
    }

    private var button: some View {
        Button(action: action) {
            Text(label)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        }
        .controlSize(.large)
        .accessibilityHint(recommended ? Text("Recommended") : Text(""))
    }
}

/// A small mark for high and critical items; nothing for normal and low.
private struct PriorityMarker: View {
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

/// "Due 10 Dec" (or with a time), red once it has passed on an open item. `compact` (list rows): the
/// weekday within the coming week ("Due Fri 13:00"), and no "at".
private struct DueLabel: View {
    let due: String
    let isOpen: Bool
    var compact = false

    var body: some View {
        if let date = HeraldDate.parse(due) {
            let dateOnly = HeraldDate.isDateOnly(due)
            let overdue = isOpen && (dateOnly ? date < Calendar.current.startOfDay(for: Date()) : date < Date())
            Label {
                Text("Due \(Self.text(date, dateOnly: dateOnly, compact: compact))")
            } icon: {
                Image(systemName: "calendar")
            }
            .foregroundStyle(overdue ? AnyShapeStyle(Color.red) : AnyShapeStyle(.secondary))
        } else {
            Label("Due \(due)", systemImage: "calendar")
                .foregroundStyle(.secondary)
        }
    }

    static func text(_ date: Date, dateOnly: Bool, compact: Bool, now: Date = Date()) -> String {
        let cal = Calendar.current
        let days = cal.dateComponents([.day], from: cal.startOfDay(for: now), to: cal.startOfDay(for: date)).day ?? 99
        let day: Date.FormatStyle = compact && (0..<7).contains(days)
            ? .dateTime.weekday(.abbreviated) : .dateTime.day().month(.abbreviated)
        if dateOnly { return date.formatted(day) }
        let time = date.formatted(.dateTime.hour().minute())
        return compact ? "\(date.formatted(day)) \(time)" : date.formatted(day.hour().minute())
    }
}

/// "Inbox", with a spinner while it refreshes, or "Not updated since 17:26" when it couldn't.
private struct InboxTitle: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Text("Inbox").font(.headline)
                ProgressView()
                    .controlSize(.small)
                    .opacity(model.loading ? 1 : 0) // keeps its space, so the title doesn't shift
            }
            .padding(.leading, 22) // balances the spinner's space, so "Inbox" stays centred
            if let since = model.staleSince {
                Text("Not updated since \(since.formatted(date: .omitted, time: .shortened))")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct ErrorLine: View {
    let text: String

    var body: some View {
        Label(text, systemImage: "exclamationmark.triangle")
            .font(.footnote)
            .foregroundStyle(.red)
    }
}

private enum ItemText {
    static func title(_ item: DecryptedItem) -> String {
        item.content?.title ?? (item.isOldKey ? "Sealed with your old key" : item.error != nil ? "Can't decrypt" : "Content deleted")
    }

    static func stateWord(_ state: ItemState) -> String {
        switch state {
        case .open: return "Open"
        case .snoozed: return "Snoozed"
        case .answered: return "Answered"
        case .done: return "Done"
        case .dismissed: return "Dismissed"
        case .expired: return "Expired"
        case .deleted: return "Deleted"
        }
    }
}

/// The server's timestamps (`toISOString`, with milliseconds) and an item's `due`, which may be a date or a date-time.
enum HeraldDate {
    private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let whole = ISO8601DateFormatter()
    private static let day: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withFullDate]
        f.timeZone = .current
        return f
    }()

    static func isDateOnly(_ s: String) -> Bool { s.count == 10 }

    static func parse(_ s: String?) -> Date? {
        guard let s else { return nil }
        if isDateOnly(s) { return day.date(from: s) }
        return fractional.date(from: s) ?? whole.date(from: s)
    }
}

struct SettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var confirmReset = false
    @State private var repair: AppModel.PairingRequest?

    var body: some View {
        NavigationStack {
            Form {
                if let link = model.link {
                    Section("Account") {
                        LabeledContent("Server", value: link.server.host ?? link.server.absoluteString)
                        LabeledContent("Key fingerprint", value: link.key.fingerprint)
                            .font(.system(.body, design: .monospaced))
                        if let device = model.me?.device { LabeledContent("This \(ThisDevice.noun)", value: device.name) }
                    }
                    Section {
                        Text("Compare the fingerprint with `herald key show` on your computer. If they differ, this \(ThisDevice.noun) can't read your items.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    SoundsSection()
                }
                if model.link != nil {
                    Section {
                        Button("Pair again from a copied link") {
                            if let text = Clipboard.string { repair = model.pairingRequest(text, replacing: true) }
                        }
                    } footer: {
                        Text("Copy a new link from `herald device add`, then tap this. You'll see the server and key "
                             + "before anything changes. Links opened from elsewhere are refused while this \(ThisDevice.noun) is set up.")
                    }
                    if let error = model.error {
                        Section { Text(error).foregroundStyle(.red) }
                    }
                }
                Section {
                    LabeledContent("Version", value: AppModel.appVersion)
                }
                Section {
                    Button("Remove from this \(ThisDevice.noun)", role: .destructive) { confirmReset = true }
                }
            }
            .navigationTitle("Settings")
            .toolbar { Button("Done") { dismiss() } }
            // Its own sheet: the app's root one can't show over this one.
            .sheet(item: $repair) { request in PairingConfirmView(request: request) }
            .confirmationDialog("Remove the key and token from this \(ThisDevice.noun)?", isPresented: $confirmReset, titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    model.reset()
                    dismiss()
                }
            } message: {
                Text("To stop the server sending to it too, run herald device revoke on your computer.")
            }
        }
    }
}

/// The sounds bundled with the app (App/Sounds, made by apple/sounds/make.py), plus the system's
/// own and silence. The raw values are what the server stores; it refuses anything else.
enum NotificationSound: String, CaseIterable, Identifiable {
    case system = "default", none, chime, ping, bell, pulse, alert

    var id: String { rawValue }

    var label: String {
        switch self {
        case .system: "Default"
        case .none: "None"
        default: rawValue.capitalized
        }
    }

    var fileURL: URL? {
        switch self {
        case .system, .none: nil
        default: Bundle.main.url(forResource: rawValue, withExtension: "caf")
        }
    }
}

/// Settings → Sounds: one sound for normal items, replies and summaries, another for high and
/// critical items. Stored on the server, so it applies to every device. Picking one plays it.
private struct SoundsSection: View {
    @EnvironmentObject private var model: AppModel
    @State private var settings: SoundSettings?
    /// Per field, what the server last said it holds: that field's own save responses (saves for a
    /// field run in order, so the latest is the server's state), and loads made while no save for the
    /// field was in flight or started. The fallback when a save fails and so does the refetch.
    @State private var confirmed: [String: String] = [:]
    @State private var failed = false
    @State private var player: AVAudioPlayer?
    /// The newest save per field ("sound", "urgent_sound"), until it settles: the next save waits for it,
    /// and load() leaves that field alone.
    @State private var saving: [String: Task<Void, Never>] = [:]
    /// Counts picks per field, so an older save's result (or failure) never overwrites a newer pick.
    @State private var generation: [String: Int] = [:]

    var body: some View {
        Section {
            if let settings {
                picker("Normal", value: settings.sound, field: "sound")
                picker("Urgent", value: settings.urgentSound, field: "urgent_sound")
            } else if failed {
                Text("Couldn't load the sound settings.").foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
        } header: {
            Text("Sounds")
        } footer: {
            Text("Urgent is for high and critical items; Normal for the rest, replies and summaries. Low items are silent. "
                 + "Applies to all your devices.")
        }
        .task { await load() }
    }

    private func picker(_ title: String, value: String, field: String) -> some View {
        Picker(title, selection: Binding(
            get: { value },
            set: { new in
                play(NotificationSound(rawValue: new))
                pick(new, field: field)
            }
        )) {
            ForEach(NotificationSound.allCases) { Text($0.label).tag($0.rawValue) }
            // A value this app doesn't know (a newer server's sound): shown as itself, not as Default.
            if NotificationSound(rawValue: value) == nil { Text(value).tag(value) }
        }
    }

    private func set(_ field: String, _ value: String, in s: inout SoundSettings) {
        if field == "sound" { s.sound = value } else { s.urgentSound = value }
    }

    private func get(_ field: String, _ s: SoundSettings) -> String {
        field == "sound" ? s.sound : s.urgentSound
    }

    /// Shows the pick at once, then saves it. Saves for a field run one after another, so the server
    /// applies picks in the order they were made and the newest settles last; a save that a newer pick
    /// has replaced by its turn is skipped. Only the newest may change what's shown. If it fails,
    /// nothing older is still in flight, so the field shows what the server actually has; if that
    /// can't be fetched either, the last value the server confirmed, so it never shows an unsaved sound.
    private func pick(_ value: String, field: String) {
        guard let client = model.client, var shown = settings else { return }
        set(field, value, in: &shown)
        settings = shown
        let n = (generation[field] ?? 0) + 1
        generation[field] = n
        let previous = saving[field]
        saving[field] = Task {
            await previous?.value
            // Replaced while it waited: the newer pick's save sends the value that matters.
            guard generation[field] == n else { return }
            do {
                let saved = try await field == "sound"
                    ? client.updateSounds(sound: value) : client.updateSounds(urgentSound: value)
                confirmed[field] = get(field, saved)
                guard generation[field] == n, var now = settings else { return }
                saving[field] = nil
                set(field, get(field, saved), in: &now)
                settings = now
            } catch {
                guard generation[field] == n else { return }
                saving[field] = nil
                model.error = "Couldn't save the sound: \(error.localizedDescription)"
                if await !load(), generation[field] == n, var now = settings, let last = confirmed[field] {
                    set(field, last, in: &now)
                    settings = now
                }
            }
        }
    }

    /// Fetches the settings; false if that failed.
    @discardableResult
    private func load() async -> Bool {
        guard let client = model.client else { return false }
        let fields = ["sound", "urgent_sound"]
        // A save in flight, or one started while loading, may land after the server answered this.
        let settled = fields.filter { saving[$0] == nil }
        let started = generation
        do {
            let server = try await client.soundSettings()
            for field in settled where saving[field] == nil && generation[field] == started[field] {
                confirmed[field] = get(field, server)
            }
            guard var now = settings else { settings = server; return true }
            // A field whose save is still in flight keeps the pick on screen; its save will settle it.
            for field in fields where saving[field] == nil {
                set(field, get(field, server), in: &now)
            }
            settings = now
            return true
        } catch {
            if settings == nil { failed = true }
            return false
        }
    }

    private func play(_ sound: NotificationSound?) {
        guard let url = sound?.fileURL else { player?.stop(); return }
        player = try? AVAudioPlayer(contentsOf: url)
        player?.play()
    }
}

/// One of an item's images: fetched, decrypted and checked on demand, cached in memory.
/// Tap to view it full screen (pinch to zoom).
struct ItemImageView: View {
    @EnvironmentObject private var model: AppModel
    let item: DecryptedItem
    let image: ItemImage
    @State private var uiImage: PlatformImage?
    @State private var failed = false
    @State private var fullScreen = false

    private var aspect: CGFloat {
        if let w = image.w, let h = image.h, w > 0, h > 0 { return CGFloat(w) / CGFloat(h) }
        return 4 / 3
    }

    var body: some View {
        Group {
            if let uiImage {
                Image(platformImage: uiImage)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .onTapGesture { fullScreen = true }
                    .accessibilityLabel(image.alt ?? "Image")
                    .accessibilityAddTraits(.isButton)
            } else {
                RoundedRectangle(cornerRadius: 8)
                    .fill(.quaternary)
                    .aspectRatio(aspect, contentMode: .fit)
                    .overlay {
                        if failed {
                            Label("Couldn't load image", systemImage: "photo.badge.exclamationmark")
                                .font(.footnote).foregroundStyle(.secondary)
                        } else {
                            ProgressView()
                        }
                    }
            }
        }
        .frame(maxWidth: .infinity)
        .task(id: image.id) {
            if uiImage != nil { return }
            if let data = await model.imageData(image, of: item), let decoded = PlatformImage(data: data) {
                uiImage = decoded
            } else {
                failed = true
            }
        }
        .fullScreenOrSheet(isPresented: $fullScreen) {
            if let uiImage { ZoomableImage(image: uiImage, alt: image.alt) }
        }
    }
}

private struct ZoomableImage: View {
    let image: PlatformImage
    let alt: String?
    @Environment(\.dismiss) private var dismiss
    @State private var scale: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1

    var body: some View {
        NavigationStack {
            Image(platformImage: image)
                .resizable()
                .scaledToFit()
                .scaleEffect(scale * pinch)
                .gesture(
                    MagnificationGesture()
                        .updating($pinch) { value, state, _ in state = value }
                        .onEnded { scale = min(max(scale * $0, 1), 5) }
                )
                .onTapGesture(count: 2) { withAnimation { scale = scale > 1 ? 1 : 2.5 } }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.black)
                .accessibilityLabel(alt ?? "Image")
                .toolbar {
                    ToolbarItem(placement: .trailingBar) { Button("Done") { dismiss() } }
                    if let alt { ToolbarItem(placement: .principal) { Text(alt).font(.footnote).foregroundStyle(.white) } }
                }
                .darkNavigationBar()
        }
    }
}

private extension View {
    /// Liquid Glass on iOS 26, a material before it.
    @ViewBuilder
    func panelBackground() -> some View {
        let shape = RoundedRectangle(cornerRadius: 28, style: .continuous)
        if #available(iOS 26, macOS 26, *) {
            glassEffect(.regular, in: shape)
        } else {
            background(.regularMaterial, in: shape)
        }
    }
}

/// "Dismissed · Undo" for five seconds after a done, dismiss or snooze, over every inbox screen.
struct UndoToast: View {
    @EnvironmentObject private var model: AppModel
    let offer: AppModel.UndoOffer

    var body: some View {
        HStack(spacing: 16) {
            Text(offer.label).font(.subheadline.weight(.medium))
            Button("Undo") { Task { await model.undoLast() } }
                .font(.subheadline.weight(.semibold))
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .panelBackground()
        .padding(.bottom, 24)
        .task(id: offer.id) {
            try? await Task.sleep(for: .seconds(5))
            if model.undoOffer?.id == offer.id { model.undoOffer = nil }
        }
    }
}

/// Which links Herald opens (security review M1; docs/security.md): web pages, mail, Mail messages.
/// Never herald:// or any other app scheme, so text quoted from a stranger can't pair the app elsewhere.
enum SafeLink {
    static let schemes: Set<String> = ["https", "mailto", "message"]

    static func allowed(_ url: URL) -> Bool {
        schemes.contains(url.scheme?.lowercased() ?? "")
    }

    /// For `.environment(\.openURL, …)`: drops every other link, including markdown ones.
    static let action = OpenURLAction { url in allowed(url) ? .systemAction : .discarded }
}

/// Shown before any pairing link takes effect: which server, which key.
struct PairingConfirmView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let request: AppModel.PairingRequest

    private var host: String { request.link.server.host?.lowercased() ?? request.link.server.absoluteString }
    private var unexpectedHost: Bool {
        #if DEBUG
        return host != AppModel.expectedHost && host != "dev.\(AppModel.expectedHost)"
        #else
        return host != AppModel.expectedHost
        #endif
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Server", value: host)
                    LabeledContent("Key fingerprint", value: request.link.key.fingerprint)
                        .font(.system(.body, design: .monospaced))
                } footer: {
                    Text("Check the fingerprint matches what `herald device add` printed on your computer.")
                }
                if unexpectedHost {
                    Section {
                        Label("This isn't your Herald server. Only pair if you made this link yourself.",
                              systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                    }
                }
                if request.replacing {
                    Section {
                        Text("This \(ThisDevice.noun) will then show that server's inbox instead of the current one.")
                    }
                }
            }
            .navigationTitle(request.replacing ? "Pair again?" : "Pair this \(ThisDevice.noun)?")
            .inlineNavigationTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Pair") {
                        let text = request.text
                        dismiss()
                        Task { await model.setUp(text) }
                    }
                }
            }
        }
    }
}
