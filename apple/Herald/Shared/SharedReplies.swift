import Foundation
import HeraldCore
import os
import Security

/// Which agent replies the app has shown (its ReplyTracker), copied into the shared keychain group
/// so the widget can count "New replies" like the app's inbox does. The app's own copy stays in its
/// user defaults; this is a mirror, written whenever that one is.
enum SharedReplies {
    private static let service = "uk.computerthings.herald.replies"
    private static let account = "read-state"
    private static let log = Logger(subsystem: "uk.computerthings.herald", category: "shared-replies")

    private static var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: SetupStore.accessGroup,
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    static func save(_ tracker: ReplyTracker) {
        guard let data = try? JSONEncoder().encode(tracker) else { return }
        let update: [String: Any] = [kSecValueData as String: data]
        var status = SecItemUpdate(baseQuery as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var add = baseQuery
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, nil)
        }
        if status != errSecSuccess { log.error("save failed: \(status, privacy: .public)") }
    }

    /// Nil until the app has saved one (then the widget counts open items only).
    static func load() -> ReplyTracker? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &out)
        if status != errSecSuccess && status != errSecItemNotFound { log.error("load failed: \(status, privacy: .public)") }
        guard status == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(ReplyTracker.self, from: data)
    }

    static func delete() {
        let status = SecItemDelete(baseQuery as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound { log.error("delete failed: \(status, privacy: .public)") }
    }
}
