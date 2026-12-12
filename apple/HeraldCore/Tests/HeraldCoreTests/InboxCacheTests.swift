import Foundation
import HeraldCore
import Testing

@Suite("Inbox cache")
struct InboxCacheTests {
    let v = Vectors.shared
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("herald-cache-\(UUID().uuidString)")
    var file: URL { dir.appendingPathComponent("inbox.json") }
    var stored: Bool { FileManager.default.fileExists(atPath: file.path) }

    func reply(_ badge: Int) -> (Int, String) {
        (200, #"{"items":[],"gone":[],"badge":\#(badge),"key_fingerprint":"\#(v.fingerprint)","server_time":"x"}"#)
    }

    @Test func aRemovedDeviceKeepsNothing() async throws {
        defer { try? FileManager.default.removeItem(at: dir) }
        let link = try SetupLink(v.pair_uri)
        let cache = InboxCache(directory: dir, build: "1")
        let t = FakeTransport([reply(3), (500, "{}"), (401, #"{"error":{"code":"unauthorized","message":"revoked"}}"#)])
        let client = HeraldClient(link, transport: t)
        #expect(try await cache.sync(client, for: link).badge == 3)
        #expect(cache.load(for: link)?.inbox.badge == 3)
        await #expect(throws: APIError.self) { try await cache.sync(client, for: link) }
        #expect(stored, "any other failure keeps it")
        await #expect(throws: APIError.self) { try await cache.sync(client, for: link) }
        #expect(!stored)
        #expect(cache.load(for: link) == nil)
    }

    @Test func onlyThisPairingThisBuildAndRecent() async throws {
        defer { try? FileManager.default.removeItem(at: dir) }
        let link = try SetupLink(v.pair_uri)
        let other = try SetupLink(v.pair_uri.replacingOccurrences(of: "6f1c2a7e", with: "6f1c2a7f"))
        let cache = InboxCache(directory: dir, build: "1")
        let inbox = try await HeraldClient(link, transport: FakeTransport([reply(1)])).inbox(updating: nil)
        let now = Date()

        cache.save(inbox, for: link, now: now)
        #expect(cache.load(for: link, now: now.addingTimeInterval(InboxCache.maxAge - 60)) != nil)
        #expect(cache.load(for: link, now: now.addingTimeInterval(InboxCache.maxAge + 60)) == nil)
        #expect(!stored, "too old: gone from disk, not just ignored")

        cache.save(inbox, for: link)
        #expect(cache.load(for: other) == nil)
        #expect(!stored)

        cache.save(inbox, for: link)
        #expect(InboxCache(directory: dir, build: "2").load(for: link) == nil)
        #expect(!stored)
    }
}
