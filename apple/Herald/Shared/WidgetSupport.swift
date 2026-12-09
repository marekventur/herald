import Foundation
import WidgetKit

/// What the app, the notification extension and the widget share about the widget:
/// its kind, its deep links, and how to ask it to refresh.
enum HeraldWidgets {
    static let kind = "HeraldInbox"

    /// Ask WidgetKit to fetch again (after the app refreshed, or a push arrived).
    static func reloadAll() {
        WidgetCenter.shared.reloadAllTimelines()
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
