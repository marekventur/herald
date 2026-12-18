import Foundation
import HeraldCore
import Testing

/// An item as the server sends it, with agent and human message ids (envelopes are irrelevant here).
/// Message `m` is stamped 10:mm; `closedAt` is a minute past 10 (nil: not given).
private func item(_ id: Int, state: String, agent: [Int] = [], human: [Int] = [], contentDeleted: Bool = false,
                  closedAt: Int? = nil) throws -> ServerItem {
    let closed = closedAt.map { #""2026-12-09T10:\#(String(format: "%02d", $0)):00.000Z""# } ?? "null"
    let messages = (agent.map { ($0, "agent") } + human.map { ($0, "human") }).map { m, sender in
        #"{"id":\#(m),"message_id":"msg-\#(m)-xx","sender":"\#(sender)","envelope":"x","at":"2026-12-09T10:\#(String(format: "%02d", m)):00.000Z"}"#
    }
    let json = """
    {"id":\(id),"agent":"hos","key_id":"k\(id)","envelope":null,"preview":null,"content_mac":null,"priority":"normal",
     "notify_at":null,"expires_at":null,"state":"\(state)","snooze_until":null,"revision":1,
     "created_at":"2026-12-09T09:00:00.000Z","updated_at":"2026-12-09T10:00:00.000Z","closed_at":\(closed),"closed_by":null,
     "status":false,"content_deleted":\(contentDeleted),"answer":null,"messages":[\(messages.joined(separator: ","))]}
    """
    return try JSONDecoder().decode(ServerItem.self, from: Data(json.utf8))
}

struct ReplyTrackerTests {
    @Test func repliesThatWereThereAtTheFirstFetchAreNotNews() throws {
        var t = ReplyTracker()
        let a = try item(1, state: "answered", agent: [5])
        #expect(!t.hasUnread(a)) // not seeded yet: nothing counts
        t.update(with: [a])
        #expect(!t.hasUnread(a))
    }

    @Test func aReplyAfterAnAnswerIsUnreadUntilOpened() throws {
        var t = ReplyTracker()
        t.update(with: [try item(1, state: "answered", human: [3])])
        let replied = try item(1, state: "answered", agent: [7], human: [3])
        t.update(with: [replied])
        #expect(t.hasUnread(replied))
        t.markSeen(replied)
        #expect(!t.hasUnread(replied))
        let again = try item(1, state: "answered", agent: [7, 9], human: [3])
        t.update(with: [again])
        #expect(t.hasUnread(again))
    }

    @Test func openItemsAndHumanMessagesDontCount() throws {
        var t = ReplyTracker()
        t.update(with: [])
        #expect(!t.hasUnread(try item(1, state: "open", agent: [4]))) // already in the inbox
        #expect(!t.hasUnread(try item(2, state: "done", human: [4]))) // the human's own message
        #expect(!t.hasUnread(try item(3, state: "done", agent: [4], contentDeleted: true))) // nothing left to read
        #expect(t.hasUnread(try item(4, state: "done", agent: [4])))
    }

    @Test func whatTheAgentWroteWhileTheItemWasOpenIsNotANewReply() throws {
        var t = ReplyTracker()
        t.update(with: [])
        t.update(with: [try item(1, state: "open", agent: [4])]) // in the inbox, never opened here
        let closed = try item(1, state: "done", agent: [4]) // then closed, say from the lock screen
        t.update(with: [closed])
        #expect(!t.hasUnread(closed))
        let replied = try item(1, state: "done", agent: [4, 6])
        t.update(with: [replied])
        #expect(t.hasUnread(replied))
    }

    @Test func aReplyToAnItemAnsweredBeforeTheAppEverSawItIsUnreadUnlessItsNotificationWasActedOn() throws {
        var t = ReplyTracker()
        t.update(with: []) // seeded
        // Arrived, answered from the lock screen, the agent replied: the first fetch sees it closed.
        let replied = try item(1, state: "answered", agent: [5], human: [4])
        t.update(with: [replied])
        #expect(t.hasUnread(replied)) // no notification acted on: unread

        // Its notification (delivered 10:06) was acted on: message 5 (10:05) is read, 9 (10:09) isn't.
        let delivered = ISO8601DateFormatter().date(from: "2026-12-09T10:06:00Z")!
        var u = ReplyTracker()
        u.update(with: [])
        let two = try item(1, state: "answered", agent: [5, 9], human: [4])
        u.markSeen(try item(1, state: "answered", agent: [5], human: [4]), messageId: nil, deliveredAt: delivered)
        #expect(!u.hasUnread(try item(1, state: "answered", agent: [5], human: [4])))
        u.markSeen(two, messageId: nil, deliveredAt: delivered)
        #expect(u.hasUnread(two))
    }

    @Test func anItemClosedElsewhereCountsOnlyWhatCameAfterItClosed() throws {
        var t = ReplyTracker()
        t.update(with: []) // seeded; this device never saw item 1 open
        // The agent wrote at 10:04, the item closed at 10:05 (on the Mac, by the agent, or expiry).
        let before = try item(1, state: "done", agent: [4], closedAt: 5)
        t.update(with: [before])
        #expect(!t.hasUnread(before))
        // Then a real follow-up at 10:08.
        let after = try item(1, state: "done", agent: [4, 8], closedAt: 5)
        t.update(with: [after])
        #expect(t.hasUnread(after))
    }

    @Test func withoutAMessageIdTheDeliveryTimeDecidesWithinTwoSeconds() throws {
        let replied = try item(1, state: "answered", agent: [5], human: [4], closedAt: 4)
        func marked(deliveredAt: String) -> ReplyTracker {
            var t = ReplyTracker()
            t.update(with: [])
            t.markSeen(replied, messageId: nil, deliveredAt: ISO8601DateFormatter().date(from: deliveredAt)!)
            return t
        }
        // Message stamped 10:05:00.
        #expect(!marked(deliveredAt: "2026-12-09T10:04:59Z").hasUnread(replied)) // 1 s of clock skew: shown
        #expect(marked(deliveredAt: "2026-12-09T10:04:57Z").hasUnread(replied)) // 3 s later: a second follow-up
    }

    @Test func thePushedMessageIdWinsOverTheClock() throws {
        var t = ReplyTracker()
        t.update(with: [])
        let two = try item(1, state: "answered", agent: [5, 6], human: [4], closedAt: 4)
        // Delivered long after both, but the push named message 5: 6 stays unread.
        t.markSeen(two, messageId: 5, deliveredAt: ISO8601DateFormatter().date(from: "2026-12-09T11:00:00Z")!)
        #expect(t.hasUnread(two))
        t.markSeen(two, messageId: 6, deliveredAt: .distantPast)
        #expect(!t.hasUnread(two))
    }

    @Test func aPushedIdThatIsntAnAgentMessageHereFallsBackToTheClock() throws {
        let two = try item(1, state: "answered", agent: [5, 9], human: [6], closedAt: 4)
        let delivered = ISO8601DateFormatter().date(from: "2026-12-09T10:06:00Z")! // after 5, before 9
        for bogus in [6, 42] { // the human's own message; an id from another item
            var t = ReplyTracker()
            t.update(with: [])
            t.markSeen(two, messageId: bogus, deliveredAt: delivered)
            #expect(t.seen[1] == 5) // by time: 5 read, 9 not
            #expect(t.hasUnread(two))
        }
    }

    @Test func withoutClosedAtAReplyCountsAsNew() throws {
        var t = ReplyTracker()
        t.update(with: [])
        #expect(t.hasUnread(try item(1, state: "done", agent: [4], closedAt: nil)))
    }

    @Test func aTimestampThatDoesntParseIsShownAndReportedOnce() throws {
        let json = """
        {"id":7,"agent":"hos","key_id":"k7","envelope":null,"preview":null,"content_mac":null,"priority":"normal",
         "notify_at":null,"expires_at":null,"state":"done","snooze_until":null,"revision":1,
         "created_at":"2026-12-09T09:00:00.000Z","updated_at":"2026-12-09T10:00:00.000Z",
         "closed_at":"2026-12-09T10:05:00.000Z","closed_by":null,"status":false,"content_deleted":false,"answer":null,
         "messages":[{"id":1,"message_id":"msg-1-xx","sender":"agent","envelope":"x","at":"yesterday"},
                     {"id":2,"message_id":"msg-2-xx","sender":"agent","envelope":"x","at":"tomorrow"}]}
        """
        let bad = try JSONDecoder().decode(ServerItem.self, from: Data(json.utf8))
        var t = ReplyTracker()
        t.update(with: [])
        #expect(t.hasUnread(bad))
        #expect(ReplyTracker.unparsable([bad]) == "timestamps that don't parse: at yesterday (message 1) and 1 more")
        #expect(ReplyTracker.unparsable([try item(1, state: "done", agent: [4], closedAt: 5)]) == nil)
    }

    @Test func aMessageFromBeforeTheCloseIsNeverANewReplyEvenWithARecord() throws {
        var t = ReplyTracker()
        t.update(with: [try item(1, state: "open", agent: [2])]) // seen up to 2 while open
        // Before the next fetch: the agent wrote 4 at 10:04, the item closed at 10:05 elsewhere.
        let closed = try item(1, state: "done", agent: [2, 4], closedAt: 5)
        t.update(with: [closed])
        #expect(!t.hasUnread(closed))
        let replied = try item(1, state: "done", agent: [2, 4, 7], closedAt: 5)
        #expect(t.hasUnread(replied))
    }

    @Test func markSeenByTimeLeavesAMessageWithABadTimestampUnread() throws {
        let json = """
        {"id":8,"agent":"hos","key_id":"k8","envelope":null,"preview":null,"content_mac":null,"priority":"normal",
         "notify_at":null,"expires_at":null,"state":"done","snooze_until":null,"revision":1,
         "created_at":"2026-12-09T09:00:00.000Z","updated_at":"2026-12-09T10:00:00.000Z",
         "closed_at":null,"closed_by":null,"status":false,"content_deleted":false,"answer":null,
         "messages":[{"id":3,"message_id":"msg-3-xx","sender":"agent","envelope":"x","at":"soon"}]}
        """
        let bad = try JSONDecoder().decode(ServerItem.self, from: Data(json.utf8))
        var t = ReplyTracker()
        t.update(with: [])
        t.markSeen(bad, messageId: nil, deliveredAt: .distantFuture)
        #expect(t.hasUnread(bad))
        t.markSeen(bad, messageId: 3, deliveredAt: .distantPast) // a named id still works
        #expect(!t.hasUnread(bad))
    }

    @Test func goneItemsAreForgotten() throws {
        var t = ReplyTracker()
        t.update(with: [try item(1, state: "done", agent: [2]), try item(2, state: "done", agent: [3])])
        t.update(with: [try item(2, state: "done", agent: [3])])
        #expect(t.seen == [2: 3])
    }
}
