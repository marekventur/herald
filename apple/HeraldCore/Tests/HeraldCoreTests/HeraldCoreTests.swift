import Crypto
import Foundation
import HeraldCore
import Testing

/// vectors.json is written by scripts/test-vectors.mjs from packages/client/e2e.mjs, the agent side.
struct Vectors: Decodable {
    struct KeyIdCase: Decodable { let agent, key, key_id: String }
    struct EnvelopeCase: Decodable { let role, agent, key_id, aad, plaintext, nonce_hex, envelope: String }
    let account_key, enc_hex, mac_hex, kid, fingerprint, content_mac, pair_uri: String
    struct ImageCase: Decodable { let agent, key_id, sha256, image_id, additional_data, bytes_hex, envelope: String }
    struct MessageCase: Decodable { let agent, key_id, sender, message_id, additional_data, plaintext, nonce_hex, envelope: String }
    let key_ids: [KeyIdCase]
    let envelopes: [EnvelopeCase]
    let image: ImageCase
    let message: MessageCase
    struct AgentKeyCase: Decodable { let agent, key, kid, key_id, additional_data, plaintext, nonce_hex, envelope: String }
    let agent_key: AgentKeyCase

    static let shared: Vectors = {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("vectors.json")
        return try! JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    }()

    var key: AccountKey { try! AccountKey(encoded: account_key) }
    func envelope(_ role: String) -> EnvelopeCase { envelopes.first { $0.role == role }! }
}

extension Data {
    init(hex: String) {
        var bytes = [UInt8]()
        var i = hex.startIndex
        while i < hex.endIndex {
            let j = hex.index(i, offsetBy: 2)
            bytes.append(UInt8(hex[i ..< j], radix: 16)!)
            i = j
        }
        self.init(bytes)
    }
}

@Suite("Same bytes as the CLI")
struct CrossLanguage {
    let v = Vectors.shared

    @Test func keyDerivation() {
        #expect(v.key.kid == v.kid)
        #expect(v.key.fingerprint == v.fingerprint)
        #expect(v.key.encoded == v.account_key)
    }

    @Test func agentKeys() throws {
        let c = v.agent_key
        let derived = v.key.agentKey(c.agent)
        #expect(derived.encoded == c.key)
        #expect(derived.kid == c.kid)
        #expect(derived.keyId(agent: c.agent, key: "refund-17") == c.key_id)
        let nonce = try AES.GCM.Nonce(data: Data(hex: c.nonce_hex))
        #expect(try derived.seal(Data(c.plaintext.utf8), additionalData: c.additional_data, nonce: nonce) == c.envelope)
        #expect(throws: HeraldCryptoError.self) { try v.key.open(c.envelope, additionalData: c.additional_data) }
    }

    @Test func keyIds() {
        for c in v.key_ids {
            #expect(v.key.keyId(agent: c.agent, key: c.key) == c.key_id)
        }
    }

    @Test(arguments: ["item", "preview", "answer"])
    func sealIsByteIdentical(role: String) throws {
        let c = v.envelope(role)
        let nonce = try AES.GCM.Nonce(data: Data(hex: c.nonce_hex))
        #expect(try v.key.seal(Data(c.plaintext.utf8), additionalData: c.aad, nonce: nonce) == c.envelope)
        #expect(EnvelopeRole(rawValue: role)!.additionalData(agent: c.agent, keyId: c.key_id) == c.aad)
    }

    @Test func opensWhatTheCLISealed() throws {
        let item = v.envelope("item")
        let content = try v.key.open(ItemContent.self, from: item.envelope, role: .item, agent: item.agent, keyId: item.key_id)
        #expect(content.key == "deploy-41")
        #expect(content.title == "Deploy build 41 to prod? ✅")
        #expect(content.mac == v.content_mac)
        #expect(content.kind == .question)
        #expect(content.options?.map(\.id) == ["yes", "no"])
        #expect(content.options?.first?.recommended == true)
        #expect(content.isPrivate == false)
        #expect(content.links?.first?.url == "https://github.com/example/pr/41")

        let p = v.envelope("preview")
        let preview = try v.key.open(ItemPreview.self, from: p.envelope, role: .preview, agent: p.agent, keyId: p.key_id)
        #expect(preview.mac == v.content_mac)
        #expect(preview.excerpt == "Release notes: 3 fixes, see the PR.")

        let a = v.envelope("answer")
        let answer = try v.key.open(AnswerContent.self, from: a.envelope, role: .answer, agent: a.agent, keyId: a.key_id)
        #expect(answer.optionId == "yes")
        #expect(answer.shownMac == v.content_mac)
    }

    @Test func setupLink() throws {
        let link = try SetupLink(v.pair_uri)
        #expect(link.server.absoluteString == "https://herald.example")
        #expect(link.deviceId == UUID(uuidString: "6f1c2a7e-0b8d-4c55-9a2e-3d1f00c0ffee"))
        #expect(link.deviceToken.hasPrefix("hd_"))
        #expect(link.key.fingerprint == v.fingerprint)
    }
}

@Suite("Envelopes refuse what they should")
struct Refusals {
    let v = Vectors.shared

    @Test func movedToAnotherItemAgentOrRole() {
        let c = v.envelope("item")
        for aad in [
            EnvelopeRole.item.additionalData(agent: c.agent, keyId: "BBBBBBBBBBBBBBBBBBBBBB"),
            EnvelopeRole.item.additionalData(agent: "health", keyId: c.key_id),
            EnvelopeRole.answer.additionalData(agent: c.agent, keyId: c.key_id),
        ] {
            #expect(throws: HeraldCryptoError.authenticationFailed) { try v.key.open(c.envelope, additionalData: aad) }
        }
    }

    @Test func tampered() {
        let c = v.envelope("item")
        var chars = Array(c.envelope)
        let i = chars.count - 5
        chars[i] = chars[i] == "A" ? "B" : "A"
        #expect(throws: HeraldCryptoError.authenticationFailed) { try v.key.open(String(chars), additionalData: c.aad) }
    }

    @Test func wrongKeySaysSo() throws {
        let other = try AccountKey(rawValue: Data(repeating: 9, count: 32))
        let c = v.envelope("item")
        #expect(throws: HeraldCryptoError.keyMismatch(envelopeKid: v.kid, ourKid: other.kid)) {
            try other.open(c.envelope, additionalData: c.aad)
        }
    }

    @Test(arguments: ["", "hv1", "hv2.4cdeb5ec.AAAA", "hv1.4CDEB5EC.AAAA", "hv1.4cdeb5ec.AA+A", "hv1.4cdeb5ec.AAAA"])
    func notAnEnvelope(text: String) {
        #expect(throws: HeraldCryptoError.self) { try v.key.open(text, additionalData: "x") }
    }

    @Test func badKeys() {
        #expect(throws: HeraldCryptoError.invalidKey) { try AccountKey(encoded: "short") }
        #expect(throws: HeraldCryptoError.invalidKey) { try AccountKey(rawValue: Data(count: 31)) }
    }

    @Test(arguments: [
        ("https://example.com/", SetupLink.ParseError.notHerald),
        ("herald://pair?v=2&u=https%3A%2F%2Fx&d=6f1c2a7e-0b8d-4c55-9a2e-3d1f00c0ffee&s=hd_AAAAAAAAAAAAAAAAAAAA&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", .unsupportedVersion),
        ("herald://pair?v=1&u=http%3A%2F%2Fevil.example&d=6f1c2a7e-0b8d-4c55-9a2e-3d1f00c0ffee&s=hd_AAAAAAAAAAAAAAAAAAAA&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", .badServer),
        ("herald://pair?v=1&u=https%3A%2F%2Fx&d=nope&s=hd_AAAAAAAAAAAAAAAAAAAA&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", .badDevice),
        ("herald://pair?v=1&u=https%3A%2F%2Fx&d=6f1c2a7e-0b8d-4c55-9a2e-3d1f00c0ffee&s=ha_AAAAAAAAAAAAAAAAAAAA&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", .badToken),
        ("herald://pair?v=1&u=https%3A%2F%2Fx&d=6f1c2a7e-0b8d-4c55-9a2e-3d1f00c0ffee&s=hd_AAAAAAAAAAAAAAAAAAAA&k=short", .badKey),
    ])
    func badSetupLinks(text: String, error: SetupLink.ParseError) {
        #expect(throws: error) { try SetupLink(text) }
    }
}

@Suite("Round trips")
struct RoundTrips {
    @Test func answerSealedHereOpensWithTheSameConstruction() throws {
        let key = try AccountKey(rawValue: Data((0 ..< 32).map { UInt8($0) }))
        let answer = AnswerContent(optionId: "no", optionLabel: "Not yet", shownMac: "m", deviceId: "d")
        let env = try key.seal(answer, role: .answer, agent: "hos", keyId: "k")
        #expect(Envelope.kid(of: env) == key.kid)
        #expect(try key.open(AnswerContent.self, from: env, role: .answer, agent: "hos", keyId: "k") == answer)
    }
}


@Suite("Images")
struct ImageTests {
    let v = Vectors.shared

    @Test func opensTheCLIsImageAndChecksItsHash() throws {
        let i = v.image
        #expect(v.key.imageId(sha256: i.sha256) == i.image_id)
        #expect(Envelope.imageAdditionalData(agent: i.agent, keyId: i.key_id, imageId: i.image_id) == i.additional_data)
        let meta = ItemImage(id: i.image_id, sha256: i.sha256, mime: "image/png")
        let data = try v.key.openImage(i.envelope, image: meta, agent: i.agent, keyId: i.key_id)
        #expect(data == Data(hex: i.bytes_hex))
        let sealed = try v.key.seal(data, additionalData: i.additional_data, nonce: try AES.GCM.Nonce(data: Data(repeating: 4, count: 12)))
        #expect(sealed == i.envelope, "byte-identical to the CLI")
    }

    @Test func refusesAWrongHashOrAnotherItemsImage() throws {
        let i = v.image
        let wrongHash = ItemImage(id: i.image_id, sha256: String(repeating: "A", count: 43), mime: "image/png")
        #expect(throws: HeraldCryptoError.self) { try v.key.openImage(i.envelope, image: wrongHash, agent: i.agent, keyId: i.key_id) }
        let meta = ItemImage(id: i.image_id, sha256: i.sha256, mime: "image/png")
        #expect(throws: HeraldCryptoError.self) { try v.key.openImage(i.envelope, image: meta, agent: i.agent, keyId: "other-item-key-id-xxxx") }
    }
}

@Suite("Messages")
struct Messages {
    let v = Vectors.shared

    @Test func sameBytesAsTheCLI() throws {
        let m = v.message
        let sender = MessageSender(rawValue: m.sender)!
        #expect(Envelope.messageAdditionalData(agent: m.agent, keyId: m.key_id, sender: sender, messageId: m.message_id) == m.additional_data)
        let nonce = try AES.GCM.Nonce(data: Data(hex: m.nonce_hex))
        #expect(try v.key.seal(Data(m.plaintext.utf8), additionalData: m.additional_data, nonce: nonce) == m.envelope)
        let opened = try v.key.openMessage(m.envelope, sender: sender, messageId: m.message_id, agent: m.agent, keyId: m.key_id)
        #expect(opened.text == "Make it shorter, then send")
    }

    @Test func boundToSenderAndId() throws {
        let m = v.message
        #expect(throws: HeraldCryptoError.self) {
            try v.key.openMessage(m.envelope, sender: .agent, messageId: m.message_id, agent: m.agent, keyId: m.key_id)
        }
        #expect(throws: HeraldCryptoError.self) {
            try v.key.openMessage(m.envelope, sender: .human, messageId: "another-id-123", agent: m.agent, keyId: m.key_id)
        }
        let env = try v.key.sealMessage("hi", sender: .human, messageId: "abcdefgh", agent: "hos", keyId: "k")
        #expect(try v.key.openMessage(env, sender: .human, messageId: "abcdefgh", agent: "hos", keyId: "k").text == "hi")
    }
}
