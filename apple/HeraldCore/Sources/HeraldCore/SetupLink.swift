import Foundation

/// What `herald device add` puts in its QR code:
/// `herald://pair?v=1&u=<server url>&d=<device uuid>&s=<device token>&k=<account key>`.
/// Everything the app needs, so it has no server URL or identity of its own.
public struct SetupLink: Equatable, Sendable {
    public var server: URL
    public var deviceId: UUID
    /// The device's bearer token (`hd_…`). Keychain only.
    public var deviceToken: String
    public var key: AccountKey

    public enum ParseError: Error, Equatable, Sendable {
        case notHerald, unsupportedVersion, badServer, badDevice, badToken, badKey
    }

    public init(_ text: String) throws {
        guard let c = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              c.scheme == "herald", c.host == "pair"
        else { throw ParseError.notHerald }
        func q(_ name: String) -> String? { c.queryItems?.first(where: { $0.name == name })?.value }
        guard q("v") == "1" else { throw ParseError.unsupportedVersion }

        // https, or http only to this machine (tests and local development).
        guard let u = q("u"), let url = URL(string: u), let host = url.host,
              url.scheme == "https" || (url.scheme == "http" && ["127.0.0.1", "localhost", "::1"].contains(host))
        else { throw ParseError.badServer }
        guard let d = q("d"), let uuid = UUID(uuidString: d) else { throw ParseError.badDevice }
        guard let s = q("s"), s.hasPrefix("hd_"), s.count >= 20, Base64URL.decode(String(s.dropFirst(3))) != nil
        else { throw ParseError.badToken }
        guard let k = q("k"), let key = try? AccountKey(encoded: k) else { throw ParseError.badKey }

        server = url
        deviceId = uuid
        deviceToken = s
        self.key = key
    }

    public static func == (a: SetupLink, b: SetupLink) -> Bool {
        a.server == b.server && a.deviceId == b.deviceId && a.deviceToken == b.deviceToken && a.key.rawValue == b.key.rawValue
    }
}
