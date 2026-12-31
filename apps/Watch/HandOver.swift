/// Whether a recording's microphone stays open past its end, handed to `StayAwake`. Only for a home command
/// that is being sent, from an app in the background, with a microphone really running: in front or merely
/// dimmed the app may open one again, and closing it there gives other audio its sound back at once.
enum HandOver {
    static func keepsMicrophone(sending: Bool, live: Bool, background: Bool) -> Bool {
        sending && live && background
    }
}
