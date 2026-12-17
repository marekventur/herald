import Foundation
import HeraldCore
import WidgetKit

/// What the app, the notification extension and the widget share about the widget:
/// its kind, its deep links, and how to ask it to refresh.
enum HeraldWidgets {
    static let kind = "HeraldInbox"
    /// The Status widget (docs/widgets.md). Both kinds share one push token.
    static let statusKind = "HeraldStatus"

    /// Ask WidgetKit to fetch again (after the app refreshed, or a push arrived).
    static func reloadAll() {
        WidgetCenter.shared.reloadAllTimelines()
    }

    /// Tell the server where widget pushes go (iOS 26+): WidgetKit's push token, or none when no
    /// widget is placed, so the server doesn't spend pushes on nothing. Called by the widget's push
    /// handler when the token changes, and by the app each time it registers for pushes (every launch
    /// once set up, in didRegister), in case the handler's call didn't get through.
    @available(iOS 26.0, macOS 26.0, *)
    static func sendPushToken(_ token: Data?) async {
        guard let link = SetupStore.load() else { return }
        let hex = token.map { $0.map { String(format: "%02x", $0) }.joined() } ?? ""
        _ = try? await HeraldClient(link).updateDevice(widgetToken: hex)
    }

    /// The app's side: the current token if a widget is placed, none if none is. If either lookup
    /// fails it sends nothing: clearing the token on a failed lookup would leave a placed widget
    /// without pushes, stale again.
    @available(iOS 26.0, macOS 26.0, *)
    static func syncPushToken() async {
        guard let configurations = try? await WidgetCenter.shared.currentConfigurations() else { return }
        guard configurations.contains(where: { $0.kind == kind || $0.kind == statusKind }) else {
            await sendPushToken(nil)
            return
        }
        guard let token = await WidgetCenter.shared.currentPushInfo?.token else { return }
        await sendPushToken(token)
    }

    /// `herald://item/<id>`: opens that item in the app.
    static func url(item id: Int) -> URL {
        URL(string: "herald://item/\(id)")!
    }

    /// The item id in a `herald://item/<id>` link; nil for anything else (setup links).
    static func itemId(from url: URL) -> Int? {
        guard url.scheme == "herald", url.host == "item" else { return nil }
        return Int(url.lastPathComponent)
    }
}
