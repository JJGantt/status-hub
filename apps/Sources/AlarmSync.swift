#if os(iOS)
import Foundation
import UIKit
import WebKit
#if canImport(AlarmKit)
import AlarmKit
import SwiftUI
#endif

// The alarms iOS itself holds (AlarmKit), kept equal to the hub's: an alarm registered here rings at its moment
// with the app closed, the phone locked, on silent or in a Focus (docs/ALARMS.md § The phone holds its alarms).
//
// Every run reads the whole feed and makes the phone match it, so a run that never happened costs nothing once
// the next one does. What runs it: the app coming to the front, any silent push (the hub sends one when its
// alarms change and asks again until the phone holds them), the open page, the watch, and a Guided Access
// session starting or ending.
enum AlarmSync {
    /// The alarms iOS holds, written into the page as `id:when`, so that it leaves their sound to iOS.
    private static weak var web: WKWebView?
    static func attach(_ w: WKWebView) { web = w; tellPage(UserDefaults.standard.stringArray(forKey: heldKey) ?? []) }

    private static func tellPage(_ keys: [String]) {
        guard let data = try? JSONSerialization.data(withJSONObject: keys), let list = String(data: data, encoding: .utf8) else { return }
        DispatchQueue.main.async { web?.evaluateJavaScript("window.__heldAlarms=\(list);", completionHandler: nil) }
    }

    private static let heldKey = "alarm_held", saidKey = "alarm_held_said", owedKey = "alarm_owed_stops", keptKey = "alarm_kept_snoozes"

    /// `mayPrompt`: iOS asks for permission once, so only a run with someone looking at the screen may ask.
    static func sync(_ why: String, mayPrompt: Bool = false, done: ((Bool) -> Void)? = nil) {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) {
            Task { let changed = await queue.run { await match(why, mayPrompt: mayPrompt) }; done?(changed) }
            return
        }
        #endif
        say([], state: "unsupported", why)
        done?(false)
    }

    /// The page answered an alarm: iOS's ring of it ends now, not once the feed has been read again.
    static func stop(_ key: String) {
        #if canImport(AlarmKit)
        if #available(iOS 26.0, *) { end(HubAlarm.id(key)) }
        #endif
    }

    /// What the phone holds, for the hub: when it changes, and once a day so that the last word never ages out.
    private static func say(_ held: [String], state: String, _ why: String) {
        let d = UserDefaults.standard
        d.set(held, forKey: heldKey)
        tellPage(held)
        let now = ([state, String(Int(Date().timeIntervalSince1970 / 86400))] + held).joined(separator: " ")
        guard d.string(forKey: saidKey) != now else { return }
        d.set(now, forKey: saidKey)
        ClientLog.note("alarm-held", ["held": held, "state": state, "why": why])
    }
}

#if canImport(AlarmKit)
@available(iOS 26.0, *)
extension AlarmSync {
    /// One run at a time: two at once would each schedule what the other was about to.
    private actor Queue {
        private var last: Task<Bool, Never>?
        func run(_ work: @escaping @Sendable () async -> Bool) async -> Bool {
            let before = last
            let t = Task { _ = await before?.value; return await work() }
            last = t
            return await t.value
        }
    }
    private static let queue = Queue()

    private struct Feed: Decodable {
        struct Item: Decodable { let id: String; let title: String?; let when: String?; let hold: Bool? }
        let items: [Item]
    }

    private static func match(_ why: String, mayPrompt: Bool) async -> Bool {
        let manager = AlarmManager.shared
        var state = manager.authorizationState
        if state == .notDetermined, mayPrompt {
            do { state = try await manager.requestAuthorization() }
            catch { ClientLog.fail("alarm-permission-failed", ["error": error]) }
        }
        guard state == .authorized else {
            say([], state: state == .denied ? "denied" : "notDetermined", why)
            return false
        }
        await payOwed()
        let feed: Feed
        do { feed = try JSONDecoder().decode(Feed.self, from: try await HubAPI.call("/api/due-widget")) }
        catch { ClientLog.warn("alarm-sync-failed", ["why": why, "error": error]); return false }

        var titles: [String: String] = [:]
        let want: [AlarmPlan.Want] = feed.items.compactMap { item in
            guard item.hold == true, let when = item.when, let at = AlarmMoment.read(when) else { return nil }
            let key = "\(item.id):\(when)"
            titles[key] = item.title ?? ""
            return .init(key: key, id: HubAlarm.id(key), at: at)
        }
        let guided = await MainActor.run { UIAccessibility.isGuidedAccessEnabled }
        var have: [UUID: AlarmPlan.Held] = [:]
        do { for a in try manager.alarms { have[a.id] = a.state == .alerting ? .ringing : .waiting } }
        catch { ClientLog.fail("alarm-list-failed", ["error": error]); return false }
        let kept = Set((UserDefaults.standard.stringArray(forKey: keptKey) ?? []).compactMap(UUID.init)).intersection(have.keys)
        UserDefaults.standard.set(kept.map(\.uuidString), forKey: keptKey)

        let steps = AlarmPlan.steps(want: want, have: have, kept: kept, now: Date(), standDown: guided)
        for id in steps.cancel {
            do { try manager.cancel(id: id) } catch { ClientLog.fail("alarm-cancel-failed", ["error": error]) }
        }
        steps.stop.forEach(end)
        for key in steps.schedule {
            guard let w = want.first(where: { $0.key == key }) else { continue }
            do { try await schedule(key, id: w.id, title: titles[key] ?? "", at: w.at) }
            catch { ClientLog.fail("alarm-schedule-failed", ["error": error, "waiting": steps.schedule.count]) }
        }
        // Read back from the system, not assumed from the steps: what matters is what it says it has.
        let now = Set(((try? manager.alarms) ?? []).map(\.id))
        say(want.filter { now.contains($0.id) }.map(\.key).sorted(), state: guided ? "guided" : "authorized", why)
        return steps != AlarmPlan.Steps()
    }

    private static func schedule(_ key: String, id: UUID, title: String, at: Date) async throws {
        let snooze = AlarmButton(text: "Snooze", textColor: .white, systemImageName: "zzz")
        let name = LocalizedStringResource(stringLiteral: title)
        let alert: AlarmPresentation.Alert
        if #available(iOS 26.1, *) {
            alert = .init(title: name, secondaryButton: snooze, secondaryButtonBehavior: .custom)
        } else {
            alert = .init(title: name, stopButton: AlarmButton(text: "Stop", textColor: .white, systemImageName: "stop.fill"),
                          secondaryButton: snooze, secondaryButtonBehavior: .custom)
        }
        let attributes = AlarmAttributes(presentation: AlarmPresentation(alert: alert),
                                         metadata: HubAlarmMetadata(itemID: itemID(key)), tintColor: .orange)
        _ = try await AlarmManager.shared.schedule(id: id, configuration: .alarm(
            schedule: .fixed(at), attributes: attributes, stopIntent: HubAlarmStop(key: key), secondaryIntent: HubAlarmSnooze(key: key)))
    }

    private static func itemID(_ key: String) -> String { String(key.prefix { $0 != ":" }) }

    /// Ends a ring if iOS is ringing it. One already over is not there to end, which is not a failure.
    private static func end(_ id: UUID) {
        guard ((try? AlarmManager.shared.alarms) ?? []).contains(where: { $0.id == id && $0.state == .alerting }) else { return }
        do { try AlarmManager.shared.stop(id: id) } catch { ClientLog.fail("alarm-stop-failed", ["error": error]) }
    }

    /// Stop or Snooze on iOS's own alarm (HubAlarmStop, HubAlarmSnooze).
    static func answered(_ key: String, snooze: Bool) async {
        let id = itemID(key)
        ClientLog.note(snooze ? "alarm-snooze" : "alarm-stop", ["id": id, "from": "iphone"])
        end(HubAlarm.id(key))
        do {
            if snooze { _ = try await HubAPI.call("/api/todos/snooze", ["id": id, "minutes": AppDelegate.alarmSnoozeMinutes]) }
            else { _ = try await HubAPI.call("/api/todos/complete", ["id": id]) }
        } catch {
            ClientLog.fail("action-failed", ["path": snooze ? "/api/todos/snooze" : "/api/todos/complete", "error": error])
            if snooze { await snoozeHere(id) } else { owe(id) }
            return
        }
        _ = await queue.run { await match(snooze ? "snooze" : "stop", mayPrompt: false) }
    }

    /// The hub never heard the snooze, so nothing would ring again: the phone rings it by itself.
    private static func snoozeHere(_ id: String) async {
        let at = Date().addingTimeInterval(Double(AppDelegate.alarmSnoozeMinutes) * 60)
        let key = "\(id):here-\(Int(at.timeIntervalSince1970))", uuid = HubAlarm.id(key)
        let d = UserDefaults.standard
        d.set((d.stringArray(forKey: keptKey) ?? []) + [uuid.uuidString], forKey: keptKey)
        do { try await schedule(key, id: uuid, title: "Snooze", at: at) }
        catch { ClientLog.fail("alarm-schedule-failed", ["error": error]) }
    }

    /// A Stop the hub never heard, sent again by the next run: until it lands, everything else rings on.
    private static func owe(_ id: String) {
        let d = UserDefaults.standard
        d.set((d.stringArray(forKey: owedKey) ?? []) + [id], forKey: owedKey)
    }
    private static func payOwed() async {
        let d = UserDefaults.standard
        for id in d.stringArray(forKey: owedKey) ?? [] {
            guard (try? await HubAPI.call("/api/todos/complete", ["id": id])) != nil else { return }
            d.set((d.stringArray(forKey: owedKey) ?? []).filter { $0 != id }, forKey: owedKey)
        }
    }
}
#endif
#endif
