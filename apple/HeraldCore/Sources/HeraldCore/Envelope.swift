import Crypto
import Foundation

/// What an envelope is for. Each is bound to its place by additional data, so
/// the server can't move one between agents, items or roles.
public enum EnvelopeRole: String, Sendable, CaseIterable {
    case item, preview, answer

    public func additionalData(agent: String, keyId: String) -> String {
        "herald/\(rawValue)/v1|\(agent)|\(keyId)"
    }
}

/// `hv1.<kid>.<base64url(nonce[12] | ciphertext | tag[16])>`, AES-256-GCM.
/// The binary part is exactly `AES.GCM.SealedBox.combined`.
public enum Envelope {
    static let prefix = "hv1."

    /// Binds an image envelope to its item and id, so the server can't move it.
    public static func imageAdditionalData(agent: String, keyId: String, imageId: String) -> String {
        "herald/image/v1|\(agent)|\(keyId)|\(imageId)"
    }

    /// Binds a message to its item, its sender and its id, so the server can't
    /// change who said it or replay it as another message.
    public static func messageAdditionalData(agent: String, keyId: String, sender: MessageSender, messageId: String) -> String {
        "herald/message/v1|\(agent)|\(keyId)|\(sender.rawValue)|\(messageId)"
    }

    /// The key tag, without decrypting.
    public static func kid(of envelope: String) -> String? {
        let parts = envelope.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "hv1", parts[1].count == 8,
              parts[1].utf8.allSatisfy({ (0x30 ... 0x39).contains($0) || (0x61 ... 0x66).contains($0) })
        else { return nil }
        return String(parts[1])
    }
}

extension AccountKey {
    /// Seal raw bytes. `nonce` is for test vectors only.
    public func seal(_ plaintext: Data, additionalData: String, nonce: AES.GCM.Nonce? = nil) throws -> String {
        let box = try AES.GCM.seal(plaintext, using: enc, nonce: nonce ?? AES.GCM.Nonce(), authenticating: Data(additionalData.utf8))
        guard let combined = box.combined else { throw HeraldCryptoError.badEnvelope }
        return "\(Envelope.prefix)\(kid).\(Base64URL.encode(combined))"
    }

    public func open(_ envelope: String, additionalData: String) throws -> Data {
        guard let envelopeKid = Envelope.kid(of: envelope) else { throw HeraldCryptoError.badEnvelope }
        guard envelopeKid == kid else { throw HeraldCryptoError.keyMismatch(envelopeKid: envelopeKid, ourKid: kid) }
        let body = envelope.dropFirst(Envelope.prefix.count + 9)
        guard let raw = Base64URL.decode(String(body)), raw.count >= 12 + 16 else { throw HeraldCryptoError.badEnvelope }
        do {
            let box = try AES.GCM.SealedBox(combined: raw)
            return try AES.GCM.open(box, using: enc, authenticating: Data(additionalData.utf8))
        } catch {
            throw HeraldCryptoError.authenticationFailed
        }
    }

    /// Seal a value as JSON for an item's role.
    public func seal<T: Encodable>(_ value: T, role: EnvelopeRole, agent: String, keyId: String) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try seal(encoder.encode(value), additionalData: role.additionalData(agent: agent, keyId: keyId))
    }

    /// Open and decode a value sealed for an item's role.
    /// An image's bytes, checked against the SHA-256 the item listed for it.
    public func openImage(_ envelope: String, image: ItemImage, agent: String, keyId: String) throws -> Data {
        let data = try open(envelope, additionalData: Envelope.imageAdditionalData(agent: agent, keyId: keyId, imageId: image.id))
        guard Base64URL.encode(Data(SHA256.hash(data: data))) == image.sha256 else { throw HeraldCryptoError.authenticationFailed }
        return data
    }

    /// Seal a message under an item. `nonce` is for test vectors only.
    public func sealMessage(_ text: String, sender: MessageSender, messageId: String, agent: String, keyId: String,
                            at: Date = Date(), nonce: AES.GCM.Nonce? = nil) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let body = try encoder.encode(MessageContent(text: text, at: at))
        let ad = Envelope.messageAdditionalData(agent: agent, keyId: keyId, sender: sender, messageId: messageId)
        return try seal(body, additionalData: ad, nonce: nonce)
    }

    public func openMessage(_ envelope: String, sender: MessageSender, messageId: String, agent: String, keyId: String) throws -> MessageContent {
        let plain = try open(envelope, additionalData: Envelope.messageAdditionalData(agent: agent, keyId: keyId, sender: sender, messageId: messageId))
        do {
            return try JSONDecoder().decode(MessageContent.self, from: plain)
        } catch {
            throw HeraldCryptoError.badPlaintext
        }
    }

    public func open<T: Decodable>(_ type: T.Type, from envelope: String, role: EnvelopeRole, agent: String, keyId: String) throws -> T {
        let plain = try open(envelope, additionalData: role.additionalData(agent: agent, keyId: keyId))
        do {
            return try JSONDecoder().decode(T.self, from: plain)
        } catch {
            throw HeraldCryptoError.badPlaintext
        }
    }
}
