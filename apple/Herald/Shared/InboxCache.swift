import Foundation
import HeraldCore

/// The last inbox this process fetched, as the server sent it (ciphertext; the key stays in the
/// keychain). The next fetch then only downloads what changed, and the app has a list to show at
/// launch before the server answers. The app, the widget and the notification extension each keep
/// their own, since they share no folder. In Caches: never backed up, and losing it only costs one full download.
enum InboxCache {
    struct Entry: Codable {
        /// Which pairing it belongs to, and which build wrote it: a newer one may read more fields.
        var owner: String
        var savedAt: Date
        var inbox: Inbox
    }

    private static var file: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.appendingPathComponent("inbox.json")
    }

    private static func owner(_ link: SetupLink) -> String {
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"
        return [build, link.server.absoluteString, link.deviceId.uuidString, link.key.fingerprint].joined(separator: "|")
    }

    static func load(for link: SetupLink) -> Entry? {
        guard let file, let data = try? Data(contentsOf: file),
              let entry = try? JSONDecoder().decode(Entry.self, from: data), entry.owner == owner(link)
        else { return nil }
        return entry
    }

    static func save(_ inbox: Inbox, for link: SetupLink) {
        guard let file, let data = try? JSONEncoder().encode(Entry(owner: owner(link), savedAt: Date(), inbox: inbox)) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        #if os(iOS)
        // The widget fetches while the phone is locked, too.
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try? data.write(to: file, options: .atomic)
        #endif
    }

    static func delete() {
        if let file { try? FileManager.default.removeItem(at: file) }
    }
}
