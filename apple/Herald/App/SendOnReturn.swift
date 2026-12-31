import SwiftUI

extension View {
    /// For a field that grows with its text. On the Mac, Return sends and Shift-Return (or Option-Return)
    /// starts a new line. On the phone, Return keeps starting a new line, and the button sends.
    @ViewBuilder func sendsOnReturn(_ send: @escaping () -> Void) -> some View {
        #if os(macOS)
        // onSubmit, not a key handler: an input method gets Return first, to accept what is being composed.
        onSubmit(send)
            // Repeats too, or holding Shift-Return would send at the second one.
            .onKeyPress(keys: [.return], phases: [.down, .repeat]) { press in
                guard press.modifiers.contains(.shift) else { return .ignored }
                NSApp.sendAction(#selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)), to: nil, from: nil)
                return .handled
            }
        #else
        self
        #endif
    }
}
