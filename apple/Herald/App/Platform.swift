import SwiftUI
#if os(iOS)
import UIKit
typealias PlatformImage = UIImage
#else
import AppKit
typealias PlatformImage = NSImage
#endif

/// The few places where iOS and macOS differ, so the views and the model stay shared.

enum Clipboard {
    static var string: String? {
        #if os(iOS)
        UIPasteboard.general.string
        #else
        NSPasteboard.general.string(forType: .string)
        #endif
    }

    static func copy(_ text: String) {
        #if os(iOS)
        UIPasteboard.general.string = text
        #else
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }
}

enum RemotePush {
    @MainActor static func register() {
        #if os(iOS)
        UIApplication.shared.registerForRemoteNotifications()
        #else
        NSApplication.shared.registerForRemoteNotifications()
        #endif
    }

    @MainActor static func unregister() {
        #if os(iOS)
        UIApplication.shared.unregisterForRemoteNotifications()
        #else
        NSApplication.shared.unregisterForRemoteNotifications()
        #endif
    }
}

extension Image {
    init(platformImage: PlatformImage) {
        #if os(iOS)
        self.init(uiImage: platformImage)
        #else
        self.init(nsImage: platformImage)
        #endif
    }
}

extension ToolbarItemPlacement {
    static var leadingBar: ToolbarItemPlacement {
        #if os(iOS)
        .topBarLeading
        #else
        .navigation
        #endif
    }

    static var trailingBar: ToolbarItemPlacement {
        #if os(iOS)
        .topBarTrailing
        #else
        .primaryAction
        #endif
    }
}

extension View {
    @ViewBuilder func inlineNavigationTitle() -> some View {
        #if os(iOS)
        navigationBarTitleDisplayMode(.inline)
        #else
        self
        #endif
    }

    @ViewBuilder func noAutocapitalization() -> some View {
        #if os(iOS)
        textInputAutocapitalization(.never)
        #else
        self
        #endif
    }

    @ViewBuilder func dismissKeyboardOnScroll() -> some View {
        #if os(iOS)
        scrollDismissesKeyboard(.interactively)
        #else
        self
        #endif
    }

    /// Full screen on the phone; a sheet on the Mac.
    @ViewBuilder func fullScreenOrSheet<Content: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) -> some View {
        #if os(iOS)
        fullScreenCover(isPresented: isPresented, content: content)
        #else
        sheet(isPresented: isPresented) { content().frame(minWidth: 600, minHeight: 450) }
        #endif
    }

    @ViewBuilder func darkNavigationBar() -> some View {
        #if os(iOS)
        toolbarBackground(.black, for: .navigationBar).toolbarColorScheme(.dark, for: .navigationBar)
        #else
        self
        #endif
    }
}

/// iOS system colours, with close Mac equivalents.
extension Color {
    static var mutedControl: Color {
        #if os(iOS)
        Color(.systemGray4)
        #else
        Color(nsColor: .tertiaryLabelColor)
        #endif
    }

    static var fieldFill: Color {
        #if os(iOS)
        Color(.tertiarySystemFill)
        #else
        Color.primary.opacity(0.06)
        #endif
    }

    static var bubbleBackground: Color {
        #if os(iOS)
        Color(.secondarySystemBackground)
        #else
        Color.primary.opacity(0.08)
        #endif
    }
}

/// What to call the device the app runs on, in user-facing text: "this phone" or "this Mac".
enum ThisDevice {
    #if os(macOS)
    static let noun = "Mac"
    #else
    static let noun = "phone"
    #endif
}
