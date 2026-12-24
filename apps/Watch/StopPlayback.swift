import SwiftUI

/// **Stops whatever the watch is playing, from whichever page is showing**: a reply being read aloud
/// (`Speaker`) or the room's microphone (`LiveListen`). One button over the whole row of pages, in the
/// corner an open session keeps its own stop in, there only while something plays (`StopRule`). It
/// observes the players itself, so the page row is not redrawn when they start and stop.
struct StopPlayback: View {
    let sessionOpen: Bool
    let livePage: Bool
    @ObservedObject private var speaker = Speaker.shared
    @ObservedObject private var live = LiveListen.shared

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .overlay(alignment: .bottomTrailing) {
                if StopRule.shows(speaking: speaker.isSpeaking, listening: live.isOn,
                                  sessionOpen: sessionOpen, livePage: livePage) {
                    Button { Self.stop() } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(.white)
                            .frame(width: 32, height: 32)
                            .background(Circle().fill(Color(hex: "#161c22")))
                            .overlay(Circle().stroke(Color(hex: "#7d8894"), lineWidth: 1))
                            .frame(width: 48, height: 48)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    // Far enough in that the disc clears the display's corner curve.
                    .padding(.trailing, 6)
                    .padding(.bottom, 6)
                }
            }
            .ignoresSafeArea()
    }

    /// Silence: the replies queued behind the one playing are dropped too, or the next would start.
    static func stop() {
        Hub.log("stop-playback", ["speaking": Speaker.shared.isSpeaking, "live": LiveListen.shared.isOn])
        SpokenCommands.shared.dropQueued()
        Speaker.shared.stop()
        LiveListen.shared.stop()
    }
}
