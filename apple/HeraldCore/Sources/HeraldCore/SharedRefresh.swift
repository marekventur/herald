/// One refresh at a time, shared by everyone who asks for it. Opening the app asks several times at
/// once (the scene, the view, a notification), and on a slow connection each extra download of the
/// inbox slows the others down.
@MainActor
public final class SharedRefresh {
    private var current: (id: Int, task: Task<Void, Never>)?
    private var lastId = 0
    private let onRunningChanged: (Bool) -> Void

    public init(onRunningChanged: @escaping (Bool) -> Void = { _ in }) {
        self.onRunningChanged = onRunningChanged
    }

    /// Wait for the refresh under way, or start one. A caller that goes away (a view's task) doesn't
    /// stop it for the others.
    public func join(_ work: @escaping @MainActor () async -> Void) async {
        if current == nil { start(work) }
        await finished()
    }

    /// Something changed, so what's under way may be out of date: cancel it and start over. Whoever
    /// was waiting for it waits for this one. The cancelled `work` must not apply what it fetched
    /// (check `Task.isCancelled` after each await).
    public func restart(_ work: @escaping @MainActor () async -> Void) async {
        current?.task.cancel()
        start(work)
        await finished()
    }

    private func start(_ work: @escaping @MainActor () async -> Void) {
        lastId += 1
        let id = lastId
        let task = Task {
            await work()
            guard current?.id == id else { return } // replaced by a restart
            current = nil
            onRunningChanged(false)
        }
        current = (id, task)
        onRunningChanged(true)
    }

    private func finished() async {
        while let running = current { await running.task.value }
    }
}
