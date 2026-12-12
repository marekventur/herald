import Foundation

/// The last inbox this process fetched, as the server sent it (ciphertext; the key stays in the
/// keychain). The next fetch then only downloads what changed, and the app has a list to show at
/// launch before the server answers. The app, the widget and the notification extension each keep
/// their own, since they share no folder. Losing it only costs one full download, so it goes as soon
/// as it shouldn't be there: the device was removed, the app reset, or nothing refreshed it for days.
public struct InboxCache: Sendable {
    public struct Entry: Codable, Sendable {
        /// Which pairing it belongs to, and which build wrote it: a newer one may read more fields.
        var owner: String
        public var savedAt: Date
        public var inbox: Inbox
    }

    public static let maxAge: TimeInterval = 3 * 86400

    private let file: URL
    private let build: String

    public init(directory: URL, build: String) {
        file = directory.appendingPathComponent("inbox.json")
        self.build = build
    }

    /// This process's own, in Caches: never backed up.
    public static let standard = InboxCache(
        directory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory,
        build: Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"
    )

    private func owner(_ link: SetupLink) -> String {
        [build, link.server.absoluteString, link.deviceId.uuidString, link.key.fingerprint].joined(separator: "|")
    }

    /// Nil, and the file gone, unless it is this pairing's and recent.
    public func load(for link: SetupLink, now: Date = Date()) -> Entry? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        guard let entry = try? JSONDecoder().decode(Entry.self, from: data), entry.owner == owner(link),
              now.timeIntervalSince(entry.savedAt) < Self.maxAge
        else {
            delete()
            return nil
        }
        return entry
    }

    public func save(_ inbox: Inbox, for link: SetupLink, now: Date = Date()) {
        guard let data = try? JSONEncoder().encode(Entry(owner: owner(link), savedAt: now, inbox: inbox)) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        #if os(iOS)
        // The widget fetches while the phone is locked, too.
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try? data.write(to: file, options: .atomic)
        #endif
    }

    public func delete() {
        try? FileManager.default.removeItem(at: file)
    }

    /// Sync from what's stored here and store the result. A device that was removed keeps nothing.
    public func sync(_ client: HeraldClient, for link: SetupLink) async throws -> Inbox {
        do {
            let inbox = try await client.inbox(updating: load(for: link)?.inbox)
            save(inbox, for: link)
            return inbox
        } catch let e as APIError where e.isUnauthorized {
            delete()
            throw e
        }
    }
}
