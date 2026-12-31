#if canImport(AlarmKit)
import ActivityKit
import AlarmKit
import AppIntents
import CryptoKit
import Foundation

// What the app, which schedules an alarm (Sources/AlarmSync.swift), and the widget extension, which draws it
// (Controls/AlarmWidget.swift), both need. AlarmKit is iOS 26 and both deploy below it, so everything is gated.

@available(iOS 26.0, *)
struct HubAlarmMetadata: AlarmMetadata {
    var itemID: String = ""
}

/// The alarm's Stop. iOS runs it in the app's process, launching the app in the background when it is closed.
/// It completes the item, which is what ends the ring on the TV, the hub page and the watch.
@available(iOS 26.0, *)
struct HubAlarmStop: LiveActivityIntent {
    static var title: LocalizedStringResource = "Stop"
    static var isDiscoverable = false
    @Parameter(title: "key") var key: String
    init() {}
    init(key: String) { self.key = key }
    func perform() async throws -> some IntentResult {
        #if HUB_APP
        await AlarmSync.answered(key, snooze: false)
        #endif
        return .result()
    }
}

/// Its Snooze: moves the item on, so every ringer goes quiet and rings again at the new moment.
@available(iOS 26.0, *)
struct HubAlarmSnooze: LiveActivityIntent {
    static var title: LocalizedStringResource = "Snooze"
    static var isDiscoverable = false
    @Parameter(title: "key") var key: String
    init() {}
    init(key: String) { self.key = key }
    func perform() async throws -> some IntentResult {
        #if HUB_APP
        await AlarmSync.answered(key, snooze: true)
        #endif
        return .result()
    }
}

/// An alarm's id on the phone, worked out from its key (`id:when`, as the page writes it). A moved alarm is
/// therefore a different one: the old is cancelled and the new scheduled with nothing kept to compare against.
enum HubAlarm {
    static func id(_ key: String) -> UUID {
        var b = [UInt8](SHA256.hash(data: Data("hub-alarm:\(key)".utf8)).prefix(16))
        b[6] = (b[6] & 0x0F) | 0x40
        b[8] = (b[8] & 0x3F) | 0x80
        return UUID(uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
    }
}
#endif
