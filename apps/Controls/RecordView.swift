import SwiftUI

// The drawing half of the Record widget, WidgetKit-free so tools/render-record.swift can write it to PNGs.

/// A microphone filling the Home Screen's small square.
struct RecordTile: View {
    var body: some View {
        Image(systemName: "mic.fill")
            .resizable().scaledToFit()
            .frame(height: 64)
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// The Lock Screen's circle. The system tints it, so it carries no colour of its own.
struct RecordCircle: View {
    var body: some View {
        Image(systemName: "mic.fill")
            .resizable().scaledToFit()
            .frame(height: 30)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// The navbar microphone's recording red.
let recordRed = Color(red: 0xe5 / 255, green: 0x48 / 255, blue: 0x4d / 255)
