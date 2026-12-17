import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

// MARK: - Wire types (what the server sends; content is ciphertext)

public struct ServerAnswer: Codable, Equatable, Sendable {
    public var envelope: String?
    public var answerId: String?
    public var shownRevision: Int?
    public var stale: Bool
    public var device: String?
    public var deviceId: String?
    public var at: String

    enum CodingKeys: String, CodingKey {
        case envelope, stale, device, at
        case answerId = "answer_id"
        case shownRevision = "shown_revision"
        case deviceId = "device_id"
    }
}

public enum ItemState: String, Codable, Sendable {
    case open, snoozed, answered, done, dismissed, expired, deleted

    public var isOpen: Bool { self == .open || self == .snoozed }
}

public enum Priority: String, Codable, Sendable {
    case low, normal, high, critical
}

public struct ServerItem: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var agent: String
    public var keyId: String
    public var envelope: String?
    public var preview: String?
    public var contentMac: String?
    public var priority: Priority
    public var notifyAt: String?
    public var expiresAt: String?
    public var state: ItemState
    public var snoozeUntil: String?
    public var revision: Int
    public var createdAt: String
    public var updatedAt: String
    public var closedAt: String?
    public var closedBy: String?
    public var contentDeleted: Bool
    /// When the human last opened it, on any device (inbox only; nil from older servers).
    public var seenAt: String?
    public var answer: ServerAnswer?
    /// The conversation, oldest first. Missing from servers before conversations.
    public var messages: [ServerMessage]?
    /// The version of this item as the inbox sync gave it (nil from anything else).
    public var etag: String?
    /// A status item: shown in a widget, not in the inbox (nil from older servers).
    public var status: Bool?

    /// For the inbox: a status lives in its widget.
    public var isStatus: Bool { status == true }

    enum CodingKeys: String, CodingKey {
        case id, agent, envelope, preview, priority, state, revision, answer, messages, etag, status
        case keyId = "key_id"
        case contentMac = "content_mac"
        case notifyAt = "notify_at"
        case expiresAt = "expires_at"
        case snoozeUntil = "snooze_until"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case closedAt = "closed_at"
        case closedBy = "closed_by"
        case contentDeleted = "content_deleted"
        case seenAt = "seen_at"
    }
}

/// One message under an item, as the server holds it (ciphertext).
public struct ServerMessage: Codable, Equatable, Identifiable, Sendable {
    public var id: Int
    public var messageId: String
    public var sender: MessageSender
    public var envelope: String
    public var at: String
    /// Human messages: the phone that sent it.
    public var device: String?
    /// Human messages: the agent has picked it up (acked its event).
    public var seen: Bool?

    enum CodingKeys: String, CodingKey {
        case id, sender, envelope, at, device, seen
        case messageId = "message_id"
    }
}

public struct Inbox: Codable, Equatable, Sendable {
    public var items: [ServerItem]
    public var badge: Int
    public var keyFingerprint: String?
    public var serverTime: String

    enum CodingKeys: String, CodingKey {
        case items, badge
        case keyFingerprint = "key_fingerprint"
        case serverTime = "server_time"
    }
}

public struct DeviceInfo: Codable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var status: String
    public var push: String?
    public var tz: String?
    public var appVersion: String?

    enum CodingKeys: String, CodingKey {
        case id, name, status, push, tz
        case appVersion = "app_version"
    }
}

public struct AccountInfo: Codable, Equatable, Sendable {
    public var name: String
    public var keyFingerprint: String?
    public var url: String

    enum CodingKeys: String, CodingKey {
        case name, url
        case keyFingerprint = "key_fingerprint"
    }
}

public struct Me: Codable, Equatable, Sendable {
    public var device: DeviceInfo
    public var account: AccountInfo
}

/// The account's notification sounds (`GET/PATCH /v1/settings`). Values: "default" (the system's),
/// "none", or a sound bundled with the app (`<name>.caf`).
public struct SoundSettings: Codable, Equatable, Sendable {
    public var sound: String
    public var urgentSound: String

    enum CodingKeys: String, CodingKey {
        case sound
        case urgentSound = "urgent_sound"
    }
}

public enum PushEnvironment: String, Codable, Sendable {
    case sandbox, production
}

/// An item with its content decrypted, or why it couldn't be.
public struct DecryptedItem: Identifiable, Sendable {
    /// Sealed with an account key this phone no longer has: from before a key rotation.
    public var isOldKey: Bool {
        if case .keyMismatch = error { return true }
        return false
    }

    public var server: ServerItem
    public var content: ItemContent?
    public var answer: AnswerContent?
    /// The conversation, decrypted; a message that won't open has `text == nil`.
    public var messages: [DecryptedMessage] = []
    public var error: HeraldCryptoError?
    public var id: Int { server.id }
}

public struct DecryptedMessage: Identifiable, Equatable, Sendable {
    public var server: ServerMessage
    public var text: String?
    public var id: Int { server.id }
    public var sender: MessageSender { server.sender }
}

// MARK: - Errors and transport

struct ErrorBody: Decodable {
    struct Inner: Decodable { let code: String; let message: String }
    let error: Inner
}

public struct APIError: Error, Equatable, Sendable {
    public var status: Int
    public var code: String
    public var message: String

    public init(status: Int, code: String, message: String) {
        self.status = status
        self.code = code
        self.message = message
    }

    /// The device token was refused: revoked, or its activation window passed. Set up again.
    /// 401, or 429 `bad_token_blocked` (the server refusing this address's wrong tokens): either way the
    /// token is not valid, and retrying won't change that.
    public var isUnauthorized: Bool { status == 401 || code == "bad_token_blocked" }
}

public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionTransport: HTTPTransport {
    let session: URLSession
    public init(session: URLSession = .shared) { self.session = session }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }
}

// MARK: - Client

/// The app's side of the API (device token). Everything content-bearing is
/// sealed or opened here with the account key; the server sees ciphertext.
public struct HeraldClient: Sendable {
    public let server: URL
    public let deviceId: UUID
    let token: String
    public let key: AccountKey
    let transport: HTTPTransport

    public init(server: URL, deviceId: UUID, token: String, key: AccountKey, transport: HTTPTransport = URLSessionTransport()) {
        self.server = server
        self.deviceId = deviceId
        self.token = token
        self.key = key
        self.transport = transport
    }

    public init(_ link: SetupLink, transport: HTTPTransport = URLSessionTransport()) {
        self.init(server: link.server, deviceId: link.deviceId, token: link.deviceToken, key: link.key, transport: transport)
    }

    // Device

    /// The first call after scanning activates the device. Compare `account.keyFingerprint` with `key.fingerprint`.
    public func me() async throws -> Me {
        try await call("GET", "/v1/devices/me")
    }

    /// `widgetToken`: the WidgetKit push token in hex, or "" for none (no widgets placed).
    /// What this build can show, for the server (devices.features): it refuses what an older build would choke on.
    public static let features = ["status"]

    public func updateDevice(pushToken: String? = nil, pushEnvironment: PushEnvironment? = nil, timeZone: String? = nil, appVersion: String? = nil, name: String? = nil, widgetToken: String? = nil) async throws -> DeviceInfo {
        var body: [String: String] = [:]
        // Each time the app reports its version, it says what it can show too.
        if appVersion != nil { body["features"] = Self.features.joined(separator: ",") }
        if let pushToken { body["push_token"] = pushToken }
        if let widgetToken { body["widget_token"] = widgetToken }
        if let pushEnvironment { body["push_env"] = pushEnvironment.rawValue }
        if let timeZone { body["tz"] = timeZone }
        if let appVersion { body["app_version"] = appVersion }
        if let name { body["name"] = name }
        struct R: Decodable { let device: DeviceInfo }
        let r: R = try await call("PATCH", "/v1/devices/me", body: body)
        return r.device
    }

    // Settings

    public func soundSettings() async throws -> SoundSettings {
        try await call("GET", "/v1/settings")
    }

    public func updateSounds(sound: String? = nil, urgentSound: String? = nil) async throws -> SoundSettings {
        var body: [String: String] = [:]
        if let sound { body["sound"] = sound }
        if let urgentSound { body["urgent_sound"] = urgentSound }
        return try await call("PATCH", "/v1/settings", body: body)
    }

    // Inbox

    /// Open items plus those closed in the last 7 days. The app uses `inbox(updating:)`.
    public func inbox() async throws -> Inbox {
        try await call("GET", "/v1/inbox")
    }

    /// The full inbox, downloading only what changed since `old` (an earlier result of this, as it
    /// was: the merge relies on it).
    public func inbox(updating old: Inbox?) async throws -> Inbox {
        // Without an etag, or past what fits in a request, an item is simply downloaded again.
        let base = (old?.items ?? []).filter { $0.etag != nil }.suffix(Self.maxKnown)
        struct Body: Encodable { let known: [String: String] }
        struct Changes: Decodable {
            let items: [ServerItem]
            let gone: [Int]
            let badge: Int
            let key_fingerprint: String?
            let server_time: String
        }
        let known = Dictionary(base.map { (String($0.id), $0.etag!) }, uniquingKeysWith: { _, b in b })
        let changes: Changes = try await send("POST", "/v1/inbox/sync", body: JSONEncoder().encode(Body(known: known)), isRead: true)
        var byId = Dictionary(base.map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
        for id in changes.gone { byId[id] = nil }
        for item in changes.items { byId[item.id] = item }
        return Inbox(items: byId.values.sorted { $0.id < $1.id }, badge: changes.badge,
                     keyFingerprint: changes.key_fingerprint, serverTime: changes.server_time)
    }

    private static let maxKnown = 2000

    public func item(_ id: Int) async throws -> ServerItem {
        struct R: Decodable { let item: ServerItem }
        let r: R = try await call("GET", "/v1/inbox/\(id)")
        return r.item
    }

    /// The key that opens `envelope`: the account key, or the agent's own key if the envelope names that one.
    /// Any other kid gets the account key, whose `open` then reports the mismatch (an old key).
    public func openingKey(_ envelope: String, agent: String) -> AccountKey {
        guard let kid = Envelope.kid(of: envelope), kid != key.kid else { return key }
        let own = key.agentKey(agent)
        return own.kid == kid ? own : key
    }

    /// The key to seal an answer or message with: the one that sealed the item (`itemKid`), so its agent can read it
    /// whichever key the agent holds. An agent without its own key gets the account key, as before agent keys.
    /// Without `itemKid`, the item is fetched to find out.
    func sealingKey(itemId: Int, agent: String, itemKid: String?) async throws -> AccountKey {
        var kid = itemKid
        if kid == nil { kid = try await item(itemId).envelope.flatMap(Envelope.kid(of:)) }
        guard let kid, kid != key.kid else { return key }
        let own = key.agentKey(agent)
        return own.kid == kid ? own : key
    }

    public func decrypt(_ item: ServerItem) -> DecryptedItem {
        var out = DecryptedItem(server: item)
        do {
            if let env = item.envelope {
                out.content = try openingKey(env, agent: item.agent)
                    .open(ItemContent.self, from: env, role: .item, agent: item.agent, keyId: item.keyId)
            }
            if let env = item.answer?.envelope {
                out.answer = try openingKey(env, agent: item.agent)
                    .open(AnswerContent.self, from: env, role: .answer, agent: item.agent, keyId: item.keyId)
            }
            out.messages = (item.messages ?? []).map { m in
                let text = try? openingKey(m.envelope, agent: item.agent).openMessage(m.envelope, sender: m.sender, messageId: m.messageId, agent: item.agent, keyId: item.keyId).text
                return DecryptedMessage(server: m, text: text)
            }
        } catch let e as HeraldCryptoError {
            out.error = e
        } catch {
            out.error = .badPlaintext
        }
        return out
    }

    /// Open a push's preview (the notification extension's job).
    public func openPreview(_ preview: String, agent: String, keyId: String) throws -> ItemPreview {
        try openingKey(preview, agent: agent).open(ItemPreview.self, from: preview, role: .preview, agent: agent, keyId: keyId)
    }

    /// Fetch, decrypt and verify one of an item's images. Returns the PNG or JPEG bytes.
    public func image(_ image: ItemImage, itemId: Int, agent: String, keyId: String) async throws -> Data {
        struct R: Decodable { let envelope: String }
        let r: R = try await call("GET", "/v1/inbox/\(itemId)/images/\(image.id)")
        return try openingKey(r.envelope, agent: agent).openImage(r.envelope, image: image, agent: agent, keyId: keyId)
    }

    // Acting

    /// Answer what the human saw: `shownMac` and `shownRevision` come from the preview or item that was on screen,
    /// never from a later fetch, so an answer to an old version is reported as stale.
    /// Retrying with the same `answerId` is safe.
    @discardableResult
    public func answer(itemId: Int, agent: String, keyId: String, shownRevision: Int, shownMac: String,
                       optionId: String? = nil, optionLabel: String? = nil, text: String? = nil,
                       answerId: String = UUID().uuidString, at: Date = Date(),
                       shownUpdatedAt: String? = nil, itemKid: String? = nil) async throws -> ServerItem {
        let content = AnswerContent(optionId: optionId, optionLabel: optionLabel, text: text, shownMac: shownMac,
                                    deviceId: deviceId.uuidString.lowercased(), at: at)
        let envelope = try await sealingKey(itemId: itemId, agent: agent, itemKid: itemKid)
            .seal(content, role: .answer, agent: agent, keyId: keyId)
        struct Body: Encodable { let envelope: String; let answer_id: String; let shown_revision: Int; let updated_at: String? }
        struct R: Decodable { let item: ServerItem }
        let r: R = try await call("POST", "/v1/inbox/\(itemId)/answer",
                                  body: Body(envelope: envelope, answer_id: answerId, shown_revision: shownRevision,
                                             updated_at: shownUpdatedAt))
        return r.item
    }

    /// Write under an item: the human's side of its conversation. Retrying with the same `messageId` is safe.
    /// `shownUpdatedAt`: the item's `updated_at` as shown; if still current, the item counts as seen
    /// (with `answer` too).
    @discardableResult
    public func sendMessage(_ text: String, itemId: Int, agent: String, keyId: String,
                            messageId: String = UUID().uuidString, shownUpdatedAt: String? = nil,
                            itemKid: String? = nil) async throws -> ServerItem {
        let envelope = try await sealingKey(itemId: itemId, agent: agent, itemKid: itemKid).sealMessage(text, sender: .human, messageId: messageId, agent: agent, keyId: keyId)
        struct Body: Encodable { let envelope: String; let message_id: String; let updated_at: String? }
        struct R: Decodable { let item: ServerItem }
        let r: R = try await call("POST", "/v1/inbox/\(itemId)/messages",
                                  body: Body(envelope: envelope, message_id: messageId, updated_at: shownUpdatedAt))
        return r.item
    }

    public enum Action: String, Sendable { case done, dismiss }

    @discardableResult
    public func act(_ action: Action, itemId: Int) async throws -> ServerItem {
        struct R: Decodable { let item: ServerItem }
        let r: R = try await call("POST", "/v1/inbox/\(itemId)/\(action.rawValue)", body: [String: String]())
        return r.item
    }

    /// The human has seen the item: a critical item stops re-alerting. Changes nothing else.
    /// `updatedAt`: the item's `updated_at` as shown, so a change that arrived after the screen was
    /// drawn doesn't count as seen.
    public func markSeen(itemId: Int, updatedAt: String? = nil) async throws {
        struct R: Decodable { let ok: Bool }
        var body: [String: String] = [:]
        if let updatedAt { body["updated_at"] = updatedAt }
        let _: R = try await call("POST", "/v1/inbox/\(itemId)/seen", body: body)
    }

    /// Takes back a done, dismiss or snooze from the last 10 minutes; the item is open again.
    @discardableResult
    public func undo(itemId: Int) async throws -> ServerItem {
        struct R: Decodable { let item: ServerItem }
        let r: R = try await call("POST", "/v1/inbox/\(itemId)/undo", body: [String: String]())
        return r.item
    }

    /// `duration`: "30m", "2h", "1d".
    @discardableResult
    public func snooze(itemId: Int, for duration: String = "1h") async throws -> ServerItem {
        struct R: Decodable { let item: ServerItem }
        let r: R = try await call("POST", "/v1/inbox/\(itemId)/snooze", body: ["for": duration])
        return r.item
    }

    // Plumbing

    func call<T: Decodable>(_ method: String, _ path: String) async throws -> T {
        try await send(method, path, body: nil)
    }

    func call<T: Decodable, B: Encodable>(_ method: String, _ path: String, body: B) async throws -> T {
        try await send(method, path, body: try JSONEncoder().encode(body))
    }

    private static let retryable: Set<URLError.Code> = [.timedOut, .networkConnectionLost, .cannotConnectToHost]

    /// `isRead`: a POST that changes nothing, so it gets a read's short timeout and its retry.
    private func send<T: Decodable>(_ method: String, _ path: String, body: Data?, isRead: Bool = false) async throws -> T {
        let isRead = isRead || method == "GET"
        guard let url = URL(string: path, relativeTo: server) else { throw URLError(.badURL) }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        req.timeoutInterval = isRead ? 15 : 30
        let data: Data, response: HTTPURLResponse
        do {
            (data, response) = try await transport.send(req)
        } catch let e as URLError where isRead && Self.retryable.contains(e.code) {
            // After the app has been suspended, the pooled connection is often dead (a cellular NAT
            // forgot it) and the first request hangs on it until it times out. A second attempt gets a
            // fresh connection. Reads only: a write might have arrived.
            (data, response) = try await transport.send(req)
        }
        guard (200 ..< 300).contains(response.statusCode) else {
            let e = try? JSONDecoder().decode(ErrorBody.self, from: data)
            throw APIError(status: response.statusCode, code: e?.error.code ?? "http_\(response.statusCode)",
                           message: e?.error.message ?? HTTPURLResponse.localizedString(forStatusCode: response.statusCode))
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
