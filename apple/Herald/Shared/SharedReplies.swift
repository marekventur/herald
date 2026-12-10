import Foundation
import HeraldCore
import Security

/// Which agent replies the app has shown (its ReplyTracker), copied into the shared keychain group
/// so the widget can count "New replies" like the app's inbox does. The app's own copy stays in its
/// user defaults; this is a mirror, written whenever that one is.
enum SharedReplies {
    private static let service = "uk.computerthings.herald.replies"
    private static let account = "read-state"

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
        if SecItemUpdate(baseQuery as CFDictionary, update as CFDictionary) == errSecItemNotFound {
            var add = baseQuery
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(add as CFDictionary, nil)
        }
    }

    /// Nil until the app has saved one (then the widget counts open items only).
    static func load() -> ReplyTracker? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(ReplyTracker.self, from: data)
    }

    static func delete() {
        SecItemDelete(baseQuery as CFDictionary)
    }
}
