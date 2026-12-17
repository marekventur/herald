import Foundation
import HeraldCore
import UserNotifications

@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()

    @Published var link: SetupLink? = SetupStore.load()
    @Published var items: [DecryptedItem] = []
    @Published var me: Me?
    @Published var error: String?
    @Published var loading = false
    /// A refresh that failed while the list still shows what it had: said quietly in the title bar,
    /// not as an error row that pushes the list down. Set only after a retry also failed.
    @Published var staleSince: Date?
    /// When the list last matched the server.
    @Published var lastSynced: Date?
    @Published var path: [Route] = [] // the inbox's navigation stack; a widget link sets it
    /// Agent replies under closed items that haven't been opened here yet (kept on this device).
    @Published private(set) var replies: ReplyTracker = AppModel.loadReplies()
    /// The last done / dismiss / snooze, offered for undo in a toast for a few seconds.
    @Published var undoOffer: UndoOffer?

    struct UndoOffer: Identifiable {
        let id = UUID()
        let label: String
        let before: ServerItem
    }

    /// The server's list as last fetched, untouched by the changes shown here before the server has
    /// them: what the next refresh builds on.
    private var synced: Inbox?

    /// Start with the list from last time, until the first refresh is in.
    private init() {
        guard let link, let cached = InboxCache.standard.load(for: link) else { return }
        synced = cached.inbox
        items = Self.list(cached.inbox, HeraldClient(link))
        lastSynced = cached.savedAt
    }

    /// Status items aren't in the inbox: they live in their widget (docs/widgets.md).
    private static func list(_ inbox: Inbox, _ client: HeraldClient) -> [DecryptedItem] {
        inbox.items.filter { $0.state != .deleted && !$0.isStatus }.map(client.decrypt)
            .filter { $0.content?.kind != .status }
            .sorted(by: order)
    }

    var client: HeraldClient? { link.map { HeraldClient($0) } }
    /// Mac: an item read while selected under "New replies", kept there until the selection moves on.
    private var heldReply: Int?
    /// Held only while it would still qualify for "New replies" apart from being read: closed and not
    /// deleted. Reopened, it belongs in the inbox (once); deleted, it goes.
    private func isHeldReply(_ item: ServerItem) -> Bool {
        item.id == heldReply && !item.state.isOpen && item.state != .deleted && !item.contentDeleted
    }

    /// Open and due now: the inbox.
    var openItems: [DecryptedItem] { items.filter { $0.server.state.isOpen && !$0.isOldKey && !Self.isLater($0) } }
    /// Closed items with an agent reply not yet opened here: back at the top of the inbox until they are.
    var replyItems: [DecryptedItem] {
        items.filter { !$0.isOldKey && (replies.hasUnread($0.server) || isHeldReply($0.server)) }
            .sorted { (ReplyTracker.latestAgentMessage($0.server) ?? 0) > (ReplyTracker.latestAgentMessage($1.server) ?? 0) }
    }

    /// The item is on screen in the foreground (the detail view calls this): its replies are read.
    /// Never from a refresh: one in the background (a lock-screen action, a Mac with its window
    /// closed) would mark a reply read that nobody saw.
    func markRepliesSeen(_ itemId: Int) {
        reportSeen(itemId)
        Task { await NotificationCleanup.clear(itemId: itemId) }
        guard let item = items.first(where: { $0.id == itemId }), replies.hasUnread(item.server) else { return }
        #if os(macOS)
        // Read now, but it stays under "New replies" while it's selected, so the list keeps its highlight.
        if selection == itemId { heldReply = itemId }
        #endif
        replies.markSeen(item.server)
        saveReplies()
    }

    /// An item on screen: tell the server, so a critical alert stops repeating and the other devices
    /// clear its notifications. Once per item version (an update, a reply, a re-alert or a snooze
    /// ending changes `updatedAt`; `seen` itself doesn't), not on every refresh. Best effort: a
    /// failure is forgotten so the next appearance retries.
    private func reportSeen(_ itemId: Int) {
        guard let item = items.first(where: { $0.id == itemId }), item.server.state != .deleted, let client else { return }
        let mark = "\(itemId)/\(item.server.updatedAt)"
        guard !acknowledged.contains(mark) else { return }
        acknowledged.insert(mark)
        Task {
            do { try await client.markSeen(itemId: itemId, updatedAt: item.server.updatedAt) } catch { acknowledged.remove(mark) }
        }
    }

    /// "itemId/updatedAt" pairs already reported seen in this run of the app.
    private var acknowledged: Set<String> = []

    /// A reply's notification was acted on: what it showed is read, even if the app never opens it.
    func markRepliesSeen(_ itemId: Int, messageId: Int?, deliveredAt date: Date) {
        guard let item = items.first(where: { $0.id == itemId }) else { return }
        replies.markSeen(item.server, messageId: messageId, deliveredAt: date)
        saveReplies()
    }

    /// Open an item, for example from a tapped notification: pushed on top of whatever is open, so a
    /// draft in another item survives. Nothing happens if the item isn't here (no blank screen) or
    /// is already on top.
    func open(itemId: Int) {
        guard items.contains(where: { $0.id == itemId }) else { return }
        #if os(macOS)
        show(itemId: itemId)
        showMainWindow?()
        #else
        if path.last != .item(itemId) { path.append(.item(itemId)) }
        #endif
    }

    /// Closed items, newest first: the History list.
    var historyItems: [DecryptedItem] {
        // ISO-8601 timestamps from the server sort correctly as strings.
        closedItems.sorted { ($0.server.closedAt ?? $0.server.updatedAt) > ($1.server.closedAt ?? $1.server.updatedAt) }
    }

    #if os(macOS)
    /// The Mac's list column shows one of these, with the selected item beside it.
    enum MacList: String, CaseIterable, Identifiable {
        case inbox, later, history
        var id: String { rawValue }
        var title: String {
            switch self {
            case .inbox: return "Inbox"
            case .later: return "Later"
            case .history: return "History"
            }
        }
    }

    @Published var macList: MacList = .inbox
    /// The item in the Mac's detail column. A notification, a link or the menu bar sets it.
    @Published var selection: Int? {
        didSet {
            if selection != heldReply { heldReply = nil }
            if selection != autoSelected { autoSelected = nil }
        }
    }
    /// The item an action selected by itself (the neighbour). Undo may still replace it: the user
    /// hasn't chosen anything yet.
    private var autoSelected: Int?
    @Published var showSettings = false

    /// What was typed under an item, kept in memory while another item is selected.
    struct Draft { var answer: String; var message: String }
    var drafts: [Int: Draft] = [:]

    /// The items in a list, in the order it shows them.
    func items(in list: MacList) -> [DecryptedItem] {
        switch list {
        case .inbox: return replyItems + InboxSection.make(openItems).flatMap(\.items) + oldKeyItems
        case .later: return laterItems
        case .history: return historyItems
        }
    }

    /// Select an item, and show the list it's in. An item not fetched yet is selected anyway:
    /// the detail shows a spinner until it arrives.
    func show(itemId: Int) {
        selection = itemId
        if !items(in: macList).contains(where: { $0.id == itemId }),
           let list = MacList.allCases.first(where: { items(in: $0).contains { $0.id == itemId } }) {
            macList = list
        }
    }

    /// The item to select once `itemId` has left the list: the first after it in the list as it was
    /// (`before`) that is still in the list now, else the nearest before it, else none. Chosen after
    /// the action, so a refresh meanwhile can't hand the selection to an item that has gone.
    private func neighbour(of itemId: Int, in before: [Int]) -> Int? {
        guard let i = before.firstIndex(of: itemId) else { return nil }
        let now = Set(items(in: macList).map(\.id))
        let after = before[(i + 1)...].first { now.contains($0) }
        return after ?? before[..<i].reversed().first { now.contains($0) }
    }

    /// Run an action on an item; if it was selected and the action went through, select its neighbour.
    private func movingSelection(from item: DecryptedItem, _ work: () async -> Bool) async -> Bool {
        let before = items(in: macList).map(\.id)
        let ok = await work()
        if ok, selection == item.id {
            let next = neighbour(of: item.id, in: before)
            selection = next
            autoSelected = next
        }
        return ok
    }
    #else
    private func movingSelection(from item: DecryptedItem, _ work: () async -> Bool) async -> Bool {
        await work()
    }
    #endif

    private static let repliesKey = "replies"
    private static func loadReplies() -> ReplyTracker {
        guard let data = UserDefaults.standard.data(forKey: repliesKey),
              let tracker = try? JSONDecoder().decode(ReplyTracker.self, from: data) else { return ReplyTracker() }
        return tracker
    }
    /// The read state belongs to the old account or pairing: all of it goes (memory, user defaults
    /// and the widget's copy), or the next save writes it back.
    private func clearReplies() {
        replies = ReplyTracker()
        UserDefaults.standard.removeObject(forKey: Self.repliesKey)
        SharedReplies.delete()
    }

    private func saveReplies() {
        if let data = try? JSONEncoder().encode(replies) { UserDefaults.standard.set(data, forKey: Self.repliesKey) }
        // The widget counts unread replies too: give it the same read state, and redraw it.
        SharedReplies.save(replies)
        HeraldWidgets.reloadAll()
    }

    /// Open items sealed with the key that was replaced: unreadable here. Listed apart, to dismiss.
    var oldKeyItems: [DecryptedItem] { items.filter { $0.server.state.isOpen && $0.isOldKey } }
    /// Open but not yet due (scheduled, or snoozed): the Later list, soonest first.
    var laterItems: [DecryptedItem] {
        items.filter { $0.server.state.isOpen && !$0.isOldKey && Self.isLater($0) }
            .sorted { (Self.laterDate($0) ?? .distantPast) < (Self.laterDate($1) ?? .distantPast) }
    }

    /// When an item comes back: the end of its snooze, or its notify_at.
    static func laterDate(_ item: DecryptedItem) -> Date? {
        if item.server.state == .snoozed, let until = HeraldDate.parse(item.server.snoozeUntil) { return until }
        return HeraldDate.parse(item.server.notifyAt)
    }

    private static func isLater(_ item: DecryptedItem) -> Bool {
        guard let at = laterDate(item) else { return false }
        return at > Date()
    }
    var closedItems: [DecryptedItem] { items.filter { !$0.server.state.isOpen } }

    static var appVersion: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?"))"
    }

    /// A pairing link waiting for the human to confirm it (security review M1).
    @Published var pendingPairing: PairingRequest?

    struct PairingRequest: Identifiable {
        let id = UUID()
        let text: String
        let link: SetupLink
        /// From Settings › Pair again: replaces the current pairing.
        let replacing: Bool
    }

    /// The only server a release build pairs with without a warning.
    static let expectedHost = "herald.computerthings.uk"

    /// A setup link from the Camera app, a paste or Settings. Nothing changes until the human
    /// confirms. Links that arrive from outside while this phone is set up are refused: one tap on
    /// a hostile link must not move the app to someone else's server and key.
    func requestPairing(_ text: String) {
        pendingPairing = pairingRequest(text, replacing: false)
        if pendingPairing == nil, link != nil, let error {
            // A link from outside, while set up: say so in an alert, not a line that scrolls away.
            refusedPairing = error
            self.error = nil
        }
    }

    /// Why a pairing link from outside was refused, for an alert.
    @Published var refusedPairing: String?

    /// Checks a link and wraps it for PairingConfirmView; nil (with `error` set) if it's refused.
    func pairingRequest(_ text: String, replacing: Bool) -> PairingRequest? {
        error = nil
        do {
            let link = try SetupLink(text)
            if self.link != nil && !replacing {
                error = "This \(ThisDevice.noun) is already set up. To switch, use Settings › Pair again."
                return nil
            }
            return PairingRequest(text: text, link: link, replacing: replacing)
        } catch {
            self.error = describe(error)
            return nil
        }
    }

    /// Activate the device, check the key, store it. Only from a confirmed PairingRequest.
    func setUp(_ text: String) async {
        error = nil
        do {
            let link = try SetupLink(text)
            let client = HeraldClient(link)
            let me = try await client.me()
            if let fp = me.account.keyFingerprint, fp != link.key.fingerprint {
                error = "This key (\(link.key.fingerprint)) is not the account's (\(fp)). Make a new link with herald device add."
                return
            }
            // Pairing again (Settings) replaces the link without a reset: the read state is the old
            // pairing's, and the widget would show it. The widget's copy goes before the new link is
            // stored, so the widget never sees the new link with the old state; the app's own only once
            // the save worked, since a failed save keeps the old link (and the next save would write
            // the old state back to the widget anyway).
            let replacing = self.link != nil
            if replacing { SharedReplies.delete() }
            try SetupStore.save(text)
            if replacing { clearReplies() }
            self.link = link
            self.me = me
            synced = nil
            #if os(macOS)
            drafts = [:] // typed under the previous account's items
            selection = nil
            #endif
            await requestNotifications()
            await refreshAfterChange()
        } catch {
            self.error = describe(error)
        }
    }

    private lazy var refresher = SharedRefresh { [weak self] in self?.loading = $0 }
    /// Whether this launch has told the server its version and what it can show (see fetchInbox).
    private var reportedFeatures = false

    /// Bring the list up to date; joins a refresh already under way.
    func refresh() async {
        guard link != nil else { return }
        await refresher.join { await self.fetchInbox() }
    }

    /// The same after a notification came in: what's under way may have asked too early, so once more
    /// after it.
    func refreshAfterNotification() async {
        guard link != nil else { return }
        await refresher.again { await self.fetchInbox() }
    }

    /// The same after something changed here (an action, a new pairing, back from the background): a
    /// refresh under way may have asked too early, or hang on a dead connection.
    func refreshAfterChange() async {
        guard link != nil else { return }
        await refresher.restart { await self.fetchInbox() }
    }

    private func fetchInbox() async {
        guard let link, let client else { return }
        do {
            let asked = Date()
            let inbox = try await client.inbox(updating: synced)
            guard self.link == link, !Task.isCancelled else { return } // the old pairing's items, or a replaced refresh's
            synced = inbox
            InboxCache.standard.save(inbox, for: link)
            items = Self.list(inbox, client)
            replies.update(with: items.map(\.server))
            saveReplies() // also redraws the widget
            lastSynced = Date()
            staleSince = nil
            if let fp = inbox.keyFingerprint, fp != client.key.fingerprint {
                error = "The account's key changed (now \(fp)). Set this \(ThisDevice.noun) up again with herald device add."
            } else {
                error = nil
            }
            await NotificationCleanup.sweep(inbox.items, askedAt: asked)
            guard self.link == link, !Task.isCancelled else { return }
            try? await UNUserNotificationCenter.current().setBadgeCount(inbox.badge)
            // Its version and what it can show (statuses), apart from the push token: a device whose push
            // registration fails must not hold up every status on the account. Once a launch, after a good sync.
            if !reportedFeatures, self.link == link {
                reportedFeatures = (try? await client.updateDevice(appVersion: Self.appVersion)) != nil
            }
            // Only Settings shows it (this device's name), so the list doesn't wait for it.
            if me == nil, let fetched = try? await client.me(), self.link == link { me = fetched }
        } catch where self.link != link || Task.isCancelled {
            // The old pairing's failure, or a replaced refresh's: nothing to say about this one.
        } catch let e as APIError where e.isUnauthorized {
            // Removed (a lost phone, say): what it had goes too, here and at the next launch.
            InboxCache.standard.delete()
            synced = nil
            items = []
            updateBadge()
            lastSynced = nil
            staleSince = nil
            error = "This \(ThisDevice.noun) was removed from the account. Set it up again with herald device add."
        } catch let e as URLError where e.code == .cancelled {
            // Cancelled (the view went away mid-refresh): nothing failed, so say nothing.
        } catch is URLError where lastSynced != nil {
            // A network failure with a list already on screen: keep the list, say it quietly.
            // Only network errors: a server error or a response we can't decode still shows.
            staleSince = lastSynced
        } catch {
            staleSince = nil
            self.error = describe(error)
        }
    }

    private static func order(_ a: DecryptedItem, _ b: DecryptedItem) -> Bool {
        let rank: [Priority: Int] = [.critical: 0, .high: 1, .normal: 2, .low: 3]
        if rank[a.server.priority]! != rank[b.server.priority]! { return rank[a.server.priority]! < rank[b.server.priority]! }
        return a.server.updatedAt > b.server.updatedAt
    }

    /// Returns whether it reached the server (`error` is set when it didn't).
    @discardableResult
    func answer(_ item: DecryptedItem, optionId: String? = nil, text: String? = nil) async -> Bool {
        await movingSelection(from: item) { await self.sendAnswer(item, optionId: optionId, text: text) }
    }

    private func sendAnswer(_ item: DecryptedItem, optionId: String?, text: String?) async -> Bool {
        guard let client, let content = item.content else { return false }
        do {
            try await client.answer(itemId: item.server.id, agent: item.server.agent, keyId: item.server.keyId,
                                    shownRevision: item.server.revision, shownMac: content.mac, optionId: optionId,
                                    optionLabel: content.options?.first { $0.id == optionId }?.label, text: text,
                                    shownUpdatedAt: item.server.updatedAt, itemKid: item.server.envelope.flatMap(Envelope.kid(of:)))
            await refreshAfterChange()
            return true
        } catch {
            self.error = describe(error)
            return false
        }
    }

    /// Write under an item. Returns false (and sets `error`) if it didn't reach the server, so the text can stay in the box.
    func sendMessage(_ text: String, _ item: DecryptedItem) async -> Bool {
        guard let client else { return false }
        do {
            try await client.sendMessage(text, itemId: item.server.id, agent: item.server.agent, keyId: item.server.keyId,
                                         shownUpdatedAt: item.server.updatedAt, itemKid: item.server.envelope.flatMap(Envelope.kid(of:)))
            await refreshAfterChange()
            return true
        } catch {
            self.error = describe(error)
            return false
        }
    }

    /// Returns whether it reached the server (`error` is set when it didn't).
    @discardableResult
    func act(_ action: HeraldClient.Action, _ item: DecryptedItem) async -> Bool {
        await movingSelection(from: item) { await self.sendAct(action, item) }
    }

    private func sendAct(_ action: HeraldClient.Action, _ item: DecryptedItem) async -> Bool {
        guard let client else { return false }
        let undo = applyLocally(item) { $0.state = action == .done ? .done : .dismissed }
        do {
            try await client.act(action, itemId: item.server.id)
            undoOffer = UndoOffer(label: action == .done ? "Marked done" : "Dismissed", before: item.server)
            await refreshAfterChange()
            return true
        } catch {
            undo()
            self.error = describe(error)
            return false
        }
    }

    /// Take back the action in `undoOffer`: open the item here at once, then on the server.
    /// Only the state fields change, so a newer revision fetched meanwhile is kept.
    func undoLast() async {
        guard let offer = undoOffer, let client else { return }
        undoOffer = nil
        if let i = items.firstIndex(where: { $0.id == offer.before.id }) {
            // The server reopens it, whatever it was before (even snoozed, then done).
            items[i].server.state = .open
            items[i].server.snoozeUntil = nil
            items[i].server.closedAt = nil
            updateBadge()
            #if os(macOS)
            // What was taken back is selected, unless the user has chosen another item since: an item
            // the action moved to by itself doesn't count.
            if selection == nil || selection == offer.before.id || selection == autoSelected {
                show(itemId: offer.before.id)
            }
            #endif
        }
        do {
            try await client.undo(itemId: offer.before.id)
        } catch {
            self.error = describe(error)
        }
        await refreshAfterChange()
    }

    /// Dismiss every item sealed with the old key, at once here, then on the server.
    func dismissOldKeyItems() async {
        guard let client else { return }
        let ids = oldKeyItems.map(\.id)
        for id in ids {
            if let i = items.firstIndex(where: { $0.id == id }) { items[i].server.state = .dismissed }
        }
        updateBadge()
        let failures = await withTaskGroup(of: Error?.self) { group in
            for id in ids {
                group.addTask {
                    do { _ = try await client.act(.dismiss, itemId: id); return nil } catch { return error }
                }
            }
            var failed: [Error] = []
            for await e in group { if let e { failed.append(e) } }
            return failed
        }
        if let first = failures.first { self.error = describe(first) }
        await refreshAfterChange()
    }

    /// Optimistic update: change the item here at once, so a swipe or a tap takes it off the list
    /// without waiting for the server. Returns a closure that puts it back if the server says no.
    private func applyLocally(_ item: DecryptedItem, _ change: (inout ServerItem) -> Void) -> () -> Void {
        guard let i = items.firstIndex(where: { $0.id == item.id }) else { return {} }
        let before = items[i]
        change(&items[i].server)
        updateBadge()
        return { [weak self] in
            guard let self, let j = self.items.firstIndex(where: { $0.id == item.id }) else { return }
            self.items[j] = before
            self.updateBadge()
        }
    }

    /// What the server's badge would say: open items that are due.
    /// What the badge counts, on the phone, the Dock and the Mac's menu bar: open, due, not snoozed.
    var badgeItems: [DecryptedItem] { openItems.filter { $0.server.state == .open } }
    var badgeCount: Int { badgeItems.count }

    #if os(macOS)
    /// Brings the Mac's window forward (set by the menu bar label, which is always on screen).
    var showMainWindow: (() -> Void)?

    /// A herald:// link, from wherever it came: an item to open, or a setup link to confirm.
    func handle(_ url: URL) {
        if let id = HeraldWidgets.itemId(from: url) {
            show(itemId: id)
        } else {
            requestPairing(url.absoluteString)
        }
        showMainWindow?()
    }
    #endif

    private func updateBadge() {
        let n = badgeCount
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(n) }
    }

    /// Decrypted image bytes, kept in memory only (never written to disk).
    private var imageCache: [String: Data] = [:]

    func imageData(_ image: ItemImage, of item: DecryptedItem) async -> Data? {
        if let hit = imageCache[image.id] { return hit }
        guard let client else { return nil }
        do {
            let data = try await client.image(image, itemId: item.server.id, agent: item.server.agent, keyId: item.server.keyId)
            imageCache[image.id] = data
            return data
        } catch {
            return nil
        }
    }

    /// Returns whether it reached the server (`error` is set when it didn't).
    @discardableResult
    func snooze(_ item: DecryptedItem, for duration: String) async -> Bool {
        await movingSelection(from: item) { await self.sendSnooze(item, for: duration) }
    }

    private func sendSnooze(_ item: DecryptedItem, for duration: String) async -> Bool {
        guard let client else { return false }
        let units: [Character: TimeInterval] = ["m": 60, "h": 3600, "d": 86400]
        let seconds = (Double(duration.dropLast()) ?? 0) * (duration.last.flatMap { units[$0] } ?? 0)
        let until = Date().addingTimeInterval(seconds).formatted(.iso8601)
        let undo = applyLocally(item) { $0.state = .snoozed; $0.snoozeUntil = until }
        do {
            try await client.snooze(itemId: item.server.id, for: duration)
            let words = ["30m": "30 minutes", "2h": "2 hours", "1d": "a day"]
            undoOffer = UndoOffer(label: "Snoozed for \(words[duration] ?? duration)", before: item.server)
            await refreshAfterChange()
            return true
        } catch {
            undo()
            self.error = describe(error)
            return false
        }
    }

    func reset() {
        SetupStore.delete()
        link = nil
        me = nil
        items = []
        synced = nil
        InboxCache.standard.delete()
        clearReplies()
        #if os(macOS)
        drafts = [:]
        selection = nil
        #endif
        error = nil
        RemotePush.unregister()
    }

    // MARK: Push

    func requestNotifications() async {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])) ?? false
        if granted { RemotePush.register() }
    }

    func didRegister(deviceToken: Data) async {
        guard let client else { return }
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        #if DEBUG
        let env = PushEnvironment.sandbox
        #else
        let env = PushEnvironment.production // TestFlight and App Store builds
        #endif
        do {
            _ = try await client.updateDevice(pushToken: token, pushEnvironment: env, timeZone: TimeZone.current.identifier,
                                              appVersion: Self.appVersion)
        } catch {
            self.error = "Couldn't register for pushes: \(describe(error))"
        }
        #if os(iOS)
        // After push_env is set: widget pushes go to the same APNs environment.
        if #available(iOS 26.0, *) { await HeraldWidgets.syncPushToken() }
        #endif
    }

    func describe(_ error: Error) -> String {
        switch error {
        case let e as APIError: return "\(e.message) (\(e.code))"
        case let e as SetupLink.ParseError: return "Not a valid Herald setup link (\(e))."
        case let e as HeraldCryptoError: return "Encryption problem: \(e)"
        default: return error.localizedDescription
        }
    }
}
