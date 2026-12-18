import HeraldCore
import SwiftUI
import UserNotifications
#if os(iOS)
import UIKit
#else
import AppKit
#endif

@main
struct HeraldApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    #else
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    #endif
    @StateObject private var model = AppModel.shared
    @Environment(\.scenePhase) private var scenePhase
    @State private var wasInBackground = false

    var body: some Scene {
        #if os(macOS)
        // A single window: opening it from the menu bar brings this one back, never a second.
        Window("Herald", id: "main") {
            // Wide enough for the list and the selected item side by side (MacInboxView).
            root.frame(minWidth: 640, idealWidth: 960, minHeight: 480, idealHeight: 680)
        }
        .defaultSize(width: 960, height: 680)
        .commands {
            CommandGroup(after: .appInfo) {
                Button("Refresh") { Task { await model.refresh() } }.keyboardShortcut("r")
            }
            // Settings stays a sheet on the window (it is the phone's view); this puts it in the app menu.
            CommandGroup(replacing: .appSettings) {
                Button("Settings…") {
                    model.showSettings = true
                    model.showMainWindow?()
                }
                .keyboardShortcut(",")
                .disabled(model.link == nil)
            }
        }

        // The count in the menu bar, and what's waiting, one click away.
        MenuBarExtra {
            MenuBarContent().environmentObject(model)
        } label: {
            MenuBarLabel().environmentObject(model)
        }
        #else
        WindowGroup(id: "main") { root }
        #endif
    }

    private var root: some View {
        Group {
            if model.link == nil {
                SetupView()
            } else {
                InboxView()
            }
        }
        .environmentObject(model)
        // A widget's item link (herald://item/<id>), a status widget's own link (iOS hands a widget's web links to
        // its app, not to the browser), or a setup link from the Camera app (herald://pair?…).
        #if os(iOS)
        .onOpenURL { url in
            if let id = HeraldWidgets.itemId(from: url) {
                model.path = [.item(id)]
            } else if SafeLink.allowed(url) {
                UIApplication.shared.open(url)
            } else {
                model.requestPairing(url.absoluteString)
            }
        }
        #endif
        .sheet(item: $model.pendingPairing) { request in
            PairingConfirmView(request: request).environmentObject(model)
        }
        .alert("Link not used", isPresented: Binding(
            get: { model.refusedPairing != nil },
            set: { if !$0 { model.refusedPairing = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.refusedPairing ?? "")
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background: wasInBackground = true
            case .active:
                // A refresh from before the app was suspended may hang on a dead connection.
                let resumed = wasInBackground
                wasInBackground = false
                Task { if resumed { await model.refreshAfterChange() } else { await model.refresh() } }
            default: break
            }
        }
    }
}

#if os(macOS)
/// The menu bar icon and count. Always on screen, so it gives the model a way to open the window.
struct MenuBarLabel: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        let n = model.badgeCount
        Label(n > 0 ? "\(n)" : "", systemImage: n > 0 ? "tray.full" : "tray")
            .labelStyle(.titleAndIcon)
            .onAppear {
                model.showMainWindow = {
                    openWindow(id: "main")
                    NSApplication.shared.activate(ignoringOtherApps: true)
                }
            }
    }
}

/// The menu bar extra: the first few open items, and a way into the window.
struct MenuBarContent: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        let all = model.badgeItems
        let items = Array(all.prefix(8))
        if model.link == nil {
            Text("Not set up")
        } else if items.isEmpty {
            Text("Nothing is waiting for you")
        } else {
            ForEach(items) { item in
                Button(item.content?.title ?? "Can't decrypt") { show(item.id) }
            }
            if all.count > items.count {
                Text("and \(all.count - items.count) more")
            }
        }
        Divider()
        Button("Open Herald") { show(nil) }.keyboardShortcut("o")
        Button("Refresh") { Task { await model.refresh() } }.keyboardShortcut("r")
        Divider()
        Button("Quit Herald") { NSApplication.shared.terminate(nil) }.keyboardShortcut("q")
    }

    private func show(_ id: Int?) {
        if let id { model.show(itemId: id) }
        openWindow(id: "main")
        NSApplication.shared.activate(ignoringOtherApps: true)
    }
}
#endif

#if os(iOS)
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        if SetupStore.load() != nil { application.registerForRemoteNotifications() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { await AppModel.shared.didRegister(deviceToken: deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in AppModel.shared.error = "Push registration failed: \(error.localizedDescription)" }
    }

    // Lock-screen and banner buttons. The app is launched in the background for these.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        // Tapping the notification itself opens its item (a reply, too, under a closed item).
        let info = PushInfo(response.notification.request.content.userInfo)
        let tapped = response.actionIdentifier == UNNotificationDefaultActionIdentifier ? info?.itemId : nil
        let reply = info?.isMessage == true ? info?.itemId : nil
        let replyMessage = info?.messageRowId
        let delivered = response.notification.date
        Task {
            _ = await HeraldNotifications.handle(response)
            await AppModel.shared.refreshAfterChange()
            // Acting on a reply's notification means it was seen.
            if let reply { await MainActor.run { AppModel.shared.markRepliesSeen(reply, messageId: replyMessage, deliveredAt: delivered) } }
            if let tapped { await MainActor.run { AppModel.shared.open(itemId: tapped) } }
            completionHandler()
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        Task { await AppModel.shared.refreshAfterNotification() }
        completionHandler([.banner, .list, .sound, .badge])
    }
}
#endif

#if os(macOS)
final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        UNUserNotificationCenter.current().delegate = self
        if SetupStore.load() != nil { NSApplication.shared.registerForRemoteNotifications() }
        // Refresh now and then too: the Mac may sleep through a push. A background activity rather
        // than a Timer, which App Nap can hold back for a long time while the window is closed.
        refresher.repeats = true
        refresher.interval = 300
        refresher.tolerance = 60
        refresher.qualityOfService = .utility
        refresher.schedule { done in
            Task {
                await AppModel.shared.refresh()
                done(.finished)
            }
        }
    }

    private let refresher = NSBackgroundActivityScheduler(identifier: "uk.computerthings.herald.refresh")

    /// herald:// links (setup links, widget links) also while no window is open.
    func application(_ application: NSApplication, open urls: [URL]) {
        Task { @MainActor in
            for url in urls { AppModel.shared.handle(url) }
        }
    }

    /// Closing the window keeps Herald in the menu bar.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func application(_ application: NSApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { await AppModel.shared.didRegister(deviceToken: deviceToken) }
    }

    func application(_ application: NSApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in AppModel.shared.error = "Push registration failed: \(error.localizedDescription)" }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        // Tapping the notification itself opens its item (a reply, too, under a closed item).
        let info = PushInfo(response.notification.request.content.userInfo)
        let tapped = response.actionIdentifier == UNNotificationDefaultActionIdentifier ? info?.itemId : nil
        let reply = info?.isMessage == true ? info?.itemId : nil
        let replyMessage = info?.messageRowId
        let delivered = response.notification.date
        Task {
            _ = await HeraldNotifications.handle(response)
            await AppModel.shared.refreshAfterChange()
            // Acting on a reply's notification means it was seen.
            if let reply { await MainActor.run { AppModel.shared.markRepliesSeen(reply, messageId: replyMessage, deliveredAt: delivered) } }
            if let tapped { await MainActor.run { AppModel.shared.open(itemId: tapped) } }
            completionHandler()
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        Task { await AppModel.shared.refreshAfterNotification() }
        completionHandler([.banner, .list, .sound, .badge])
    }
}
#endif
