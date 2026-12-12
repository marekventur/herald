import Testing
@testable import HeraldCore

/// Work that stays under way until the test opens it, and applies nothing once cancelled.
@MainActor
private final class Work {
    var started = 0
    var applied: [Int] = []
    private var waiting: [Int: CheckedContinuation<Void, Never>] = [:]

    func run() async {
        started += 1
        let n = started
        await withCheckedContinuation { waiting[n] = $0 }
        if !Task.isCancelled { applied.append(n) }
    }

    func finish(_ n: Int) { waiting.removeValue(forKey: n)?.resume() }

    func waitForStart(_ n: Int) async {
        while waiting[n] == nil { await Task.yield() }
    }
}

@MainActor
@Suite("Shared refresh", .timeLimit(.minutes(1)))
struct SharedRefreshTests {
    @Test func callersAtOnceShareOne() async {
        var running: [Bool] = []
        let refresh = SharedRefresh { running.append($0) }
        let work = Work()
        let callers = (0 ..< 3).map { _ in Task { await refresh.join { await work.run() } } }
        await work.waitForStart(1)
        for _ in 0 ..< 20 { await Task.yield() }
        work.finish(1)
        for c in callers { await c.value }
        #expect(work.started == 1)
        #expect(work.applied == [1])
        #expect(running == [true, false])
    }

    @Test func aLaterCallerStartsANewOne() async {
        let refresh = SharedRefresh()
        let work = Work()
        for n in 1 ... 2 {
            let caller = Task { await refresh.join { await work.run() } }
            await work.waitForStart(n)
            work.finish(n)
            await caller.value
        }
        #expect(work.applied == [1, 2])
    }

    @Test func aRestartReplacesWhatIsUnderWay() async {
        var running: [Bool] = []
        let refresh = SharedRefresh { running.append($0) }
        let work = Work()
        var joinedReturned = false
        let joined = Task {
            await refresh.join { await work.run() }
            joinedReturned = true
        }
        await work.waitForStart(1)
        let restarted = Task { await refresh.restart { await work.run() } }
        await work.waitForStart(2)
        work.finish(1) // the cancelled one ends late: it applies nothing and ends nothing
        for _ in 0 ..< 20 { await Task.yield() }
        #expect(!joinedReturned, "who waited for the first waits for its replacement")
        #expect(running.last == true)
        work.finish(2)
        await joined.value
        await restarted.value
        #expect(work.applied == [2])
        #expect(running.last == false)
    }

    @Test func aBurstLetsItFinishAndThenRunsOnceMore() async {
        var running: [Bool] = []
        let refresh = SharedRefresh { running.append($0) }
        let work = Work()
        let first = Task { await refresh.join { await work.run() } }
        await work.waitForStart(1)
        let burst = (0 ..< 5).map { _ in Task { await refresh.again { await work.run() } } }
        for _ in 0 ..< 20 { await Task.yield() }
        #expect(work.started == 1)
        work.finish(1)
        await work.waitForStart(2)
        #expect(work.applied == [1], "the slow one was not thrown away")
        work.finish(2)
        await first.value
        for b in burst { await b.value }
        #expect(work.applied == [1, 2])
        #expect(running == [true, false])
    }

    @Test func aRestartCoversWhatWasToRunNext() async {
        let refresh = SharedRefresh()
        let work = Work()
        let first = Task { await refresh.join { await work.run() } }
        await work.waitForStart(1)
        let queued = Task { await refresh.again { await work.run() } }
        for _ in 0 ..< 20 { await Task.yield() }
        let restarted = Task { await refresh.restart { await work.run() } }
        await work.waitForStart(2)
        work.finish(1)
        work.finish(2)
        for t in [first, queued, restarted] { await t.value }
        #expect(work.applied == [2])
        #expect(work.started == 2)
    }

    @Test func aCallerGoingAwayDoesNotStopIt() async {
        let refresh = SharedRefresh()
        let work = Work()
        let view = Task { await refresh.join { await work.run() } }
        await work.waitForStart(1)
        view.cancel()
        let other = Task { await refresh.join { await work.run() } }
        for _ in 0 ..< 20 { await Task.yield() }
        work.finish(1)
        await other.value
        #expect(work.applied == [1])
    }
}
