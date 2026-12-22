import WidgetKit
import SwiftUI

// Home Screen and Lock Screen: one tap opens the app already recording a command (`statushub://record` →
// RecordLaunch, the same way in as the Record control). It shows no data, so its timeline is one entry
// that never refreshes.

struct RecordEntry: TimelineEntry { let date: Date }

struct RecordProvider: TimelineProvider {
    func placeholder(in context: Context) -> RecordEntry { RecordEntry(date: Date()) }
    func getSnapshot(in context: Context, completion: @escaping (RecordEntry) -> Void) { completion(RecordEntry(date: Date())) }
    func getTimeline(in context: Context, completion: @escaping (Timeline<RecordEntry>) -> Void) {
        completion(Timeline(entries: [RecordEntry(date: Date())], policy: .never))
    }
}

struct RecordWidgetView: View {
    @Environment(\.widgetFamily) private var family

    var body: some View {
        Group {
            if family == .accessoryCircular {
                ZStack { AccessoryWidgetBackground(); RecordCircle() }
            } else {
                RecordTile().widgetAccentable()
            }
        }
        .widgetURL(URL(string: "statushub://record"))
        .accessibilityLabel("Record")
        .containerBackground(for: .widget) { if family != .accessoryCircular { recordRed } }
    }
}

struct RecordWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "com.jaredgantt.statushub.recordwidget", provider: RecordProvider()) { _ in RecordWidgetView() }
            .configurationDisplayName("Record")
            .supportedFamilies([.systemSmall, .accessoryCircular])
    }
}
