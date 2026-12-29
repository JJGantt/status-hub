/// Claiming the audio session for a ring. iOS lets an app claim it alone only while the app is in front: a
/// claim that would silence other apps is refused from the background (`cannotInterruptOthers`), and one that
/// mixes with them is allowed. So a ring that starts behind another app is claimed mixed.
enum AlarmClaim {
    enum How: Equatable { case alone, mixed }

    /// `activate(mixing)` sets the category and activates. Throws only when both ways are refused, or for any
    /// other reason the first one is.
    static func claim(refused: (Error) -> Bool, activate: (Bool) throws -> Void) throws -> How {
        do { try activate(false); return .alone } catch where refused(error) { try activate(true); return .mixed }
    }

    /// The form of a session's category and options (raw values) that mixes with other apps, for handing the
    /// session back from the background, where one that does not mix is refused. Solo ambient has no mixing
    /// option: its mixing form is ambient, which obeys the mute switch the same. Ambient always mixes.
    static func mixing(category: String, options: UInt) -> (category: String, options: UInt) {
        let ambient = "AVAudioSessionCategoryAmbient", mixWithOthers: UInt = 1
        if category == "AVAudioSessionCategorySoloAmbient" || category == ambient { return (ambient, options) }
        return (category, options | mixWithOthers)
    }
}
