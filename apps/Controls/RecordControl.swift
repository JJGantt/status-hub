import WidgetKit
import SwiftUI
import AppIntents

// Lock Screen / Control Center control (iOS 18+): a "Record" button that opens Status Hub straight into a
// voice command. HubVoiceIntent opens the app and runs there (RecordLaunch), so the control needs none of
// the app's code. RecordWidget.swift is the same launch as a Home Screen and Lock Screen widget.
struct RecordControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "com.jaredgantt.statushub.record") {
            ControlWidgetButton(action: HubVoiceIntent()) {
                Label("Record", systemImage: "mic.fill")
            }
        }
        .displayName("Record")
    }
}

// One widgetkit-extension can host both ControlWidgets and ordinary Widgets, so every widget ships
// here rather than in a target of its own (see RingsWidget.swift for why that matters: a new target
// means a new bundle id, which needs a provisioning profile this account can't currently issue).
@main
struct StatusHubControlsBundle: WidgetBundle {
    init() { CrashReport.start(ownerOnly: true) { ClientLog.ended($0) } }

    var body: some Widget {
        RecordControl()
        RecordWidget()
        RingsWidget()
        TodoWidget()
        ReposWidget()
        // What an alarm iOS holds looks like on the Lock Screen (AlarmWidget.swift); not a widget anyone places.
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) { HubAlarmWidget() }
        #endif
    }
}
