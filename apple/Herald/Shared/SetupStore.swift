import Foundation
import HeraldCore
import Security

/// The setup link (server, device id and token, account key) in the keychain,
/// shared by the app and the notification extension through a keychain access
/// group (team-prefixed; no App Group needed). Readable after the first unlock
/// since boot, so the extension can decrypt pushes while the phone is locked.
enum SetupStore {
    static let accessGroup = "C44RY2DMX8.uk.computerthings.herald.shared"
    private static let service = "uk.computerthings.herald.setup"
    private static let account = "setup-link"

    private static var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup,
            // On the Mac, access groups need the data protection keychain (the iOS-style one).
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    static func save(_ linkText: String) throws {
        delete()
        var query = baseQuery
        query[kSecValueData as String] = Data(linkText.utf8)
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status),
                          userInfo: [NSLocalizedDescriptionKey: "Couldn't save to the keychain (\(status))"])
        }
    }

    static func load() -> SetupLink? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess,
              let data = out as? Data, let text = String(data: data, encoding: .utf8)
        else { return nil }
        return try? SetupLink(text)
    }

    static func delete() {
        SecItemDelete(baseQuery as CFDictionary)
    }
}
