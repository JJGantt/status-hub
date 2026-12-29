import Foundation

/// A naive local stamp from the feed as a moment on this device's clock and zone, as the TV reads it on the
/// Pi's. To the second when the stamp has seconds: a timer's does, and read to the minute it rings early.
enum AlarmMoment {
    private static func formatter(_ format: String) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = format
        return f
    }
    private static let second = formatter("yyyy-MM-dd'T'HH:mm:ss")
    private static let minute = formatter("yyyy-MM-dd'T'HH:mm")

    static func read(_ when: String?) -> Date? {
        guard let when, when.count >= 16 else { return nil }
        return when.count >= 19 ? second.date(from: String(when.prefix(19))) : minute.date(from: String(when.prefix(16)))
    }
}
