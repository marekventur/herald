import Crypto
import Foundation

/// Why an envelope or key was refused. Mirrors cli/e2e.mjs's E2EError codes.
public enum HeraldCryptoError: Error, Equatable, Sendable {
    /// Not a 32-byte base64url account key.
    case invalidKey
    /// Not shaped like an `hv1` envelope.
    case badEnvelope
    /// Sealed with a different account key (its tag names the other key).
    case keyMismatch(envelopeKid: String, ourKid: String)
    /// Failed authentication: tampered with, or moved from another item, agent or role.
    case authenticationFailed
    /// Decrypted, but the plaintext isn't the expected JSON.
    case badPlaintext
}

/// The account key shared by the CLI and every phone, and what is derived from it.
/// See packages/client/e2e.mjs for the construction; vectors.json keeps the two in step.
public struct AccountKey: Sendable {
    /// The 32 raw bytes. Keep in the keychain; never send anywhere.
    public let rawValue: Data
    let enc: SymmetricKey
    let mac: SymmetricKey
    /// First 4 fingerprint bytes, lowercase hex: tags every envelope. Not secret.
    public let kid: String
    /// "4F2A-91C3-0B7E-55D1", for humans to compare with `herald key show`. Not secret.
    public let fingerprint: String

    public init(rawValue: Data) throws {
        guard rawValue.count == 32 else { throw HeraldCryptoError.invalidKey }
        self.rawValue = rawValue
        let ikm = SymmetricKey(data: rawValue)
        func derive(_ info: String, _ count: Int) -> SymmetricKey {
            HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: Data(), info: Data(info.utf8), outputByteCount: count)
        }
        enc = derive("herald/v1/enc", 32)
        mac = derive("herald/v1/mac", 32)
        let fp = derive("herald/v1/fingerprint", 8).withUnsafeBytes { Data($0) }
        let hex = fp.map { String(format: "%02x", $0) }.joined()
        kid = String(hex.prefix(8))
        let upper = hex.uppercased()
        fingerprint = stride(from: 0, to: 16, by: 4).map { i in
            let start = upper.index(upper.startIndex, offsetBy: i)
            return String(upper[start ..< upper.index(start, offsetBy: 4)])
        }.joined(separator: "-")
    }

    /// From its text form, as in the setup link's `k`.
    public init(encoded: String) throws {
        guard let raw = Base64URL.decode(encoded.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            throw HeraldCryptoError.invalidKey
        }
        try self.init(rawValue: raw)
    }

    public var encoded: String { Base64URL.encode(rawValue) }

    /// An agent's own key, derived from this account key (e2e.mjs agentKey). An app that should see only its own
    /// items holds it instead of the account key. The phone opens such an agent's items with it, picked by kid, and
    /// seals every answer and message with it, so the agent can read them whichever key it holds.
    public func agentKey(_ agent: String) -> AccountKey {
        let raw = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: rawValue), salt: Data(),
                                         info: Data("herald/v1/agent|\(agent)".utf8), outputByteCount: 32)
        return try! AccountKey(rawValue: raw.withUnsafeBytes { Data($0) }) // always 32 bytes
    }

    /// What the server knows an item by instead of its key (the phone gets it from the server; this is for checks).
    /// What the server stores an image under (cli/e2e.mjs imageId).
    public func imageId(sha256: String) -> String {
        let tag = HMAC<SHA256>.authenticationCode(for: Data("image\u{0}\(sha256)".utf8), using: mac)
        return Base64URL.encode(Data(tag).prefix(16))
    }

    public func keyId(agent: String, key: String) -> String {
        let tag = HMAC<SHA256>.authenticationCode(for: Data("key\u{0}\(agent)\u{0}\(key)".utf8), using: mac)
        return Base64URL.encode(Data(tag).prefix(16))
    }
}
