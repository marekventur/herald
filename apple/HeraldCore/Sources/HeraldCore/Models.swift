import Foundation

public enum ItemKind: String, Codable, Sendable {
    case notice, todo, question
    /// A Home Screen widget, not an inbox item: never alerts (docs/widgets.md).
    case status
}

public struct ItemOption: Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var recommended: Bool?

    public init(id: String, label: String, recommended: Bool? = nil) {
        self.id = id
        self.label = label
        self.recommended = recommended
    }
}

public struct ItemLink: Codable, Equatable, Hashable, Sendable {
    public var label: String
    public var url: String
}

/// An image attached to an item. Its bytes are a separate envelope on the server,
/// fetched by `id` and checked against `sha256` (base64url) after decrypting.
public struct ItemImage: Codable, Equatable, Hashable, Sendable {
    public var id: String
    public var sha256: String
    /// "image/png" or "image/jpeg".
    public var mime: String
    public var w: Int?
    public var h: Int?
    public var alt: String?

    public init(id: String, sha256: String, mime: String, w: Int? = nil, h: Int? = nil, alt: String? = nil) {
        self.id = id
        self.sha256 = sha256
        self.mime = mime
        self.w = w
        self.h = h
        self.alt = alt
    }
}

/// An item's content: the plaintext of its `envelope`.
public struct ItemContent: Codable, Equatable, Sendable {
    public var v: Int
    /// The agent's own key for the item. The server only ever sees its HMAC.
    public var key: String
    /// The version id; an answer echoes it as `shown_mac`.
    public var mac: String
    public var kind: ItemKind
    public var title: String
    /// Markdown. Render without HTML.
    public var body: String?
    public var options: [ItemOption]?
    public var allowText: Bool
    public var isPrivate: Bool
    public var group: String?
    public var links: [ItemLink]?
    public var images: [ItemImage]?
    /// ISO-8601.
    public var due: String?
    /// A status only: the one number or word that matters, for the Lock Screen and as the fallback.
    public var value: String?
    /// A status only: the widget tree the agent drew (docs/widgets.md).
    public var widget: JSONValue?

    enum CodingKeys: String, CodingKey {
        case v, key, mac, kind, title, body, options, group, links, images, due, value, widget
        case allowText = "allow_text"
        case isPrivate = "private"
    }
}

/// The small part the Notification Service Extension decrypts to show a push:
/// the plaintext of an item's `preview`.
public struct ItemPreview: Codable, Equatable, Sendable {
    public var v: Int
    public var kind: ItemKind
    public var title: String
    public var excerpt: String?
    /// Dropped (null) when the preview had to shrink to fit a push.
    public var options: [ItemOption]?
    public var allowText: Bool
    public var isPrivate: Bool
    public var group: String?
    public var mac: String
    /// The item's first image (not for private items), for the notification.
    public var image: ItemImage?

    enum CodingKeys: String, CodingKey {
        case v, kind, title, excerpt, options, group, mac, image
        case allowText = "allow_text"
        case isPrivate = "private"
    }
}

/// The human's answer, sealed on the phone: the plaintext of an answer envelope.
public struct AnswerContent: Codable, Equatable, Sendable {
    public var v: Int = 1
    public var optionId: String?
    public var optionLabel: String?
    public var text: String?
    /// The `mac` of the version the human saw: from the preview or item they answered.
    public var shownMac: String
    public var deviceId: String
    /// ISO-8601.
    public var at: String

    public init(optionId: String? = nil, optionLabel: String? = nil, text: String? = nil, shownMac: String, deviceId: String, at: Date = Date()) {
        self.optionId = optionId
        self.optionLabel = optionLabel
        self.text = text
        self.shownMac = shownMac
        self.deviceId = deviceId
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        self.at = f.string(from: at)
    }

    enum CodingKeys: String, CodingKey {
        case v, text, at
        case optionId = "option_id"
        case optionLabel = "option_label"
        case shownMac = "shown_mac"
        case deviceId = "device_id"
    }
}

/// Who wrote a message under an item.
public enum MessageSender: String, Codable, Sendable {
    case human, agent
}

/// A message's plaintext.
public struct MessageContent: Codable, Equatable, Sendable {
    public var v: Int = 1
    public var text: String
    /// ISO-8601.
    public var at: String

    public init(text: String, at: Date = Date()) {
        self.text = text
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        self.at = f.string(from: at)
    }
}
