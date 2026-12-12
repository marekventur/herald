import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import HeraldCore
import Testing

/// Records requests and answers from a script.
final class FakeTransport: HTTPTransport, @unchecked Sendable {
    var requests: [URLRequest] = []
    var replies: [(Int, String)]
    init(_ replies: [(Int, String)]) { self.replies = replies }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let (status, body) = replies.isEmpty ? (500, "{}") : replies.removeFirst()
        if status == -1 { throw URLError(.timedOut) } // a request that hangs on a dead connection
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
        return (Data(body.utf8), response)
    }
}

func bodyJSON(_ r: URLRequest) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: r.httpBody ?? Data()) as? [String: Any]) ?? [:]
}

@Suite("API client")
struct APIClientTests {
    let v = Vectors.shared

    func client(_ t: FakeTransport) throws -> HeraldClient {
        HeraldClient(try SetupLink(v.pair_uri), transport: t)
    }

    func serverItem(state: String = "open") -> String {
        let item = v.envelope("item")
        return """
        {"id":12,"agent":"\(item.agent)","key_id":"\(item.key_id)","envelope":"\(item.envelope)","preview":null,
         "content_mac":"\(v.content_mac)","priority":"normal","notify_at":null,"expires_at":null,"state":"\(state)",
         "snooze_until":null,"revision":2,"created_at":"2026-12-08T08:00:00.000Z","updated_at":"2026-12-08T08:00:00.000Z",
         "last_posted_at":"2026-12-08T08:00:00.000Z","closed_at":null,"closed_by":null,"content_deleted":false,"answer":null}
        """
    }

    @Test func authenticatesAndDecryptsTheInbox() async throws {
        let t = FakeTransport([(200, #"{"items":[\#(serverItem())],"badge":1,"key_fingerprint":"\#(v.fingerprint)","server_time":"x"}"#)])
        let c = try client(t)
        let inbox = try await c.inbox()
        #expect(t.requests[0].value(forHTTPHeaderField: "Authorization") == "Bearer hd_\(String(repeating: "A", count: 43))")
        #expect(t.requests[0].url?.absoluteString == "https://herald.example/v1/inbox")
        #expect(inbox.keyFingerprint == c.key.fingerprint)
        let d = c.decrypt(inbox.items[0])
        #expect(d.error == nil)
        #expect(d.content?.title == "Deploy build 41 to prod? ✅")
    }

    @Test func answerIsSealedAndCarriesWhatWasShown() async throws {
        let t = FakeTransport([(200, #"{"item":\#(serverItem(state: "answered"))}"#)])
        let c = try client(t)
        let item = v.envelope("item")
        try await c.answer(itemId: 12, agent: item.agent, keyId: item.key_id, shownRevision: 1, shownMac: v.content_mac,
                           optionId: "yes", optionLabel: "Deploy", answerId: "answer-123")
        let r = t.requests[0]
        #expect(r.httpMethod == "POST")
        #expect(r.url?.path == "/v1/inbox/12/answer")
        let body = bodyJSON(r)
        #expect(body["answer_id"] as? String == "answer-123")
        #expect(body["shown_revision"] as? Int == 1)
        let envelope = try #require(body["envelope"] as? String)
        #expect(!envelope.contains("Deploy"))
        let opened = try c.key.open(AnswerContent.self, from: envelope, role: .answer, agent: item.agent, keyId: item.key_id)
        #expect(opened.optionId == "yes")
        #expect(opened.shownMac == v.content_mac)
        #expect(opened.deviceId == "6f1c2a7e-0b8d-4c55-9a2e-3d1f00c0ffee", "lowercase, as the server stores it")
    }

    @Test func errorsComeBackTyped() async throws {
        let t = FakeTransport([(401, #"{"error":{"code":"unauthorized","message":"revoked"}}"#)])
        await #expect(throws: APIError(status: 401, code: "unauthorized", message: "revoked")) { try await client(t).me() }
    }

    @Test func aBlockedBadTokenIsAnAuthFailure() async throws {
        #expect(APIError(status: 429, code: "bad_token_blocked", message: "x").isUnauthorized)
        #expect(!APIError(status: 429, code: "rate_limited", message: "x").isUnauthorized)
        #expect(APIError(status: 401, code: "unauthorized", message: "x").isUnauthorized)
    }

    @Test func aReadThatTimesOutIsRetriedOnce() async throws {
        let t = FakeTransport([(-1, ""), (200, #"{"items":[],"badge":0,"key_fingerprint":"\#(v.fingerprint)","server_time":"x"}"#)])
        let inbox = try await client(t).inbox()
        #expect(inbox.items.isEmpty)
        #expect(t.requests.count == 2)
    }

    @Test func aWriteThatTimesOutIsNotRetried() async throws {
        let t = FakeTransport([(-1, ""), (200, "{}")])
        await #expect(throws: URLError.self) { try await client(t).updateDevice(pushToken: "ab", pushEnvironment: .sandbox) }
        #expect(t.requests.count == 1)
    }

    @Test func updateDeviceSendsOnlyWhatIsSet() async throws {
        let t = FakeTransport([(200, #"{"device":{"id":"x","name":"Phone","status":"active","push":"sandbox","tz":"Europe/London","app_version":null}}"#)])
        let d = try await client(t).updateDevice(pushToken: "ab", pushEnvironment: .sandbox)
        #expect(d.push == "sandbox")
        #expect(bodyJSON(t.requests[0]).keys.sorted() == ["push_env", "push_token"])
    }

    @Test func aWrongKeyIsReportedPerItem() throws {
        let link = try SetupLink(v.pair_uri)
        let other = HeraldClient(server: link.server, deviceId: link.deviceId, token: link.deviceToken,
                                 key: try AccountKey(rawValue: Data(repeating: 1, count: 32)), transport: FakeTransport([]))
        let item = try JSONDecoder().decode(ServerItem.self, from: Data(serverItem().utf8))
        if case .keyMismatch = other.decrypt(item).error {} else { Issue.record("expected keyMismatch") }
    }
}

/// Against a real server, driven by scripts/live-swift-test.mjs (skipped otherwise).
@Suite("Live server", .enabled(if: ProcessInfo.processInfo.environment["HERALD_LIVE_SETUP"] != nil))
struct LiveServerTests {
    @Test func scanActivateDecryptAnswer() async throws {
        let env = ProcessInfo.processInfo.environment
        let c = HeraldClient(try SetupLink(env["HERALD_LIVE_SETUP"]!))
        let me = try await c.me()
        #expect(me.device.status == "active")
        #expect(me.account.keyFingerprint == c.key.fingerprint)
        _ = try await c.updateDevice(pushToken: String(repeating: "ab", count: 32), pushEnvironment: .sandbox,
                                     timeZone: "Europe/London", appVersion: "live-test")

        let inbox = try await c.inbox()
        let items = inbox.items.map(c.decrypt)
        let q = try #require(items.first { $0.content?.title == env["HERALD_LIVE_TITLE"] })
        let content = try #require(q.content)
        #expect(q.server.preview == nil, "the list leaves it out")
        let sealedPreview = try await c.item(q.server.id).preview
        let preview = try c.openPreview(try #require(sealedPreview), agent: q.server.agent, keyId: q.server.keyId)
        #expect(preview.mac == content.mac)
        if let sha = env["HERALD_LIVE_IMAGE_SHA"] {
            let image = try #require(content.images?.first)
            #expect(image.sha256 == sha)
            #expect(image.mime == "image/png" && image.w == 1 && image.h == 1 && image.alt == "a dot")
            #expect(preview.image?.id == image.id)
            let data = try await c.image(image, itemId: q.server.id, agent: q.server.agent, keyId: q.server.keyId)
            #expect(data.count == 70)
        }
        let option = try #require(content.options?.first { $0.id == "yes" })
        let answered = try await c.answer(itemId: q.server.id, agent: q.server.agent, keyId: q.server.keyId,
                                          shownRevision: q.server.revision, shownMac: preview.mac,
                                          optionId: option.id, optionLabel: option.label)
        #expect(answered.state == .answered)
    }
}
