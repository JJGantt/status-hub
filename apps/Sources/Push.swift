#if os(iOS)
import UIKit
import WebKit
import UserNotifications
import WidgetKit

// APNs push for the native iOS shell. The device token is registered with the hub by a same-origin
// fetch() INSIDE the authenticated WKWebView, so it rides the hub auth cookie the app already holds —
// no separate native credential needed. The AppDelegate handles permission + APNs registration; the
// web-view coordinator calls PushManager.attach(_:) once the page has loaded.
final class PushManager {
    static let shared = PushManager()
    private weak var webView: WKWebView?
    private var token: String?

    func setToken(_ t: String) { token = t; flush() }
    func attach(_ wv: WKWebView) { webView = wv; flush() }

    private func flush() {
        guard let token, let wv = webView else { return }
        // A Debug (Xcode) build gets a sandbox APNs token; a Release (TestFlight/App Store) build gets
        // a production token. Report which so the server targets the matching APNs gateway per token.
        #if DEBUG
        let env = "sandbox"
        #else
        let env = "production"
        #endif
        // The phone's IANA zone travels with the user, so the hub uses it as "where the user is" — a reminder
        // set for 4pm should fire at 4pm wherever the user actually is, not 4pm Eastern. Re-sent on every
        // launch, so crossing a timezone corrects itself the next time the app opens.
        let tz = TimeZone.current.identifier
        let js = """
        fetch('/api/register-push',{method:'POST',headers:{'Content-Type':'application/json'},\
        body:JSON.stringify({token:'\(token)',platform:'ios',environment:'\(env)',tz:'\(tz)'})}).catch(function(){});
        """
        DispatchQueue.main.async { wv.evaluateJavaScript(js, completionHandler: nil) }
    }
}

// Hub calls made natively rather than through the WebView. A notification action fires with the app
// in the BACKGROUND and no page loaded, so it can't ride the web session the way token registration
// does — it authenticates with the same derived token the 'hub' cookie carries (X-Hub-Token).
enum HubAPI {
    private static func request(_ path: String, method: String, json: [String: Any]?) -> URLRequest? {
        guard let url = URL(string: Auth.host + path), let token = Auth.token() else { return nil }
        var r = URLRequest(url: url)
        r.httpMethod = method
        r.timeoutInterval = 20
        r.setValue(token, forHTTPHeaderField: "X-Hub-Token")
        if let json {
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try? JSONSerialization.data(withJSONObject: json)
        }
        return r
    }

    // The hub returns the resulting overdue count, so acting on a reminder corrects the badge in the
    // same round trip — no second request, and no waiting on a throttled silent push. `done` always
    // runs, including on failure, so the system's action handler can finish either way.
    static func post(_ path: String, _ json: [String: Any], done: @escaping () -> Void) {
        guard let req = request(path, method: "POST", json: json) else {
            ClientLog.fail("action-failed", ["path": path, "error": "no hub token"]); return done()
        }
        URLSession.shared.dataTask(with: req) { data, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            // A notification action that did not land (a STOP, a snooze, an approval) is a failure; a 5xx
            // the hub reported itself.
            if let err { ClientLog.fail("action-failed", ["path": path, "error": err]) }
            else if !(200..<300).contains(code) && code < 500 { ClientLog.fail("action-failed", ["path": path, "error": "HTTP \(code)"]) }
            applyBadge(data); DispatchQueue.main.async(execute: done)
        }.resume()
    }

    /// One request, answered with its body: a GET, or a POST when there is `json`. Throws for anything but a 2xx.
    static func call(_ path: String, _ json: [String: Any]? = nil) async throws -> Data {
        guard let req = request(path, method: json == nil ? "GET" : "POST", json: json) else { throw URLError(.userAuthenticationRequired) }
        let (data, resp) = try await URLSession.shared.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else { throw NSError(domain: "HubAPI", code: code, userInfo: [NSLocalizedDescriptionKey: "\(path) answered \(code)"]) }
        return data
    }

    /// Re-read the true count. Called when the app foregrounds, so the badge self-corrects even if a
    /// background push was throttled away.
    static func refreshBadge() {
        guard let req = request("/api/badge", method: "GET", json: nil) else { return }
        URLSession.shared.dataTask(with: req) { data, _, _ in applyBadge(data) }.resume()
    }

    private static func applyBadge(_ data: Data?) {
        guard let data,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let n = obj["badge"] as? Int else { return }
        DispatchQueue.main.async { UNUserNotificationCenter.current().setBadgeCount(n) }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    // The one button on a reminder notification: **Done**, which COMPLETES the item — it scores, and
    // the item stays on the day as something that happened. Anything else is dismissing the
    // notification, which is the system's own gesture and needs no button of ours. There is no snooze:
    // a dated item that has not happened yet is moved by asking, not by a button that silently rewrites
    // its time. A BACKGROUND action (no .foreground), so it acts without launching the app.
    private static let reminderCategory = UNNotificationCategory(
        identifier: "REMINDER",
        actions: [UNNotificationAction(identifier: "REMINDER_DONE", title: "Done", options: [])],
        intentIdentifiers: [], options: [])

    // An ALARM's notification (docs/ALARMS.md): **Stop** completes the item and **Snooze** moves it
    // `alarmSnoozeMinutes` on, and either one silences the TV and every open page, which ring from the
    // item. Background actions, so the phone does not open. Registered on the watch as well.
    private static let alarmCategory = UNNotificationCategory(
        identifier: "ALARM",
        actions: [UNNotificationAction(identifier: "ALARM_STOP", title: "Stop", options: []),
                  UNNotificationAction(identifier: "ALARM_SNOOZE", title: "Snooze", options: [])],
        intentIdentifiers: [], options: [])
    /// The same as the hub page's SNOOZE_MIN and the watch's.
    nonisolated static let alarmSnoozeMinutes = 9

    // An orchestrator answer worth reading (docs/WATCH.md, "The inbox"). No buttons;
    // `customDismissAction` is what reports a swipe-away. Swiped away, it is marked read here; tapped,
    // the app opens the chat on the answer and the page marks it read once it has landed there.
    private static let answerCategory = UNNotificationCategory(
        identifier: "VOICE_ANSWER", actions: [], intentIdentifiers: [], options: [.customDismissAction])

    // A session blocked on a permission dialog (docs/PROMPTS.md): Approve or Deny answers the dialog
    // itself, through the hook waiting on the hub. Background actions, so the phone is not opened;
    // tapping the banner opens the session like a reply does. The same category is registered on the
    // watch, which answers there rather than waking the phone.
    private static let promptCategory = UNNotificationCategory(
        identifier: "SESSION_PROMPT",
        actions: [UNNotificationAction(identifier: "PROMPT_ALLOW", title: "Approve", options: []),
                  UNNotificationAction(identifier: "PROMPT_DENY", title: "Deny", options: [.destructive])],
        intentIdentifiers: [], options: [])

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories([Self.reminderCategory, Self.alarmCategory, Self.answerCategory,
                                                                       Self.promptCategory])
        CrashReport.start(ownerOnly: true) { ClientLog.ended($0) }  // how earlier runs ended -> /api/clientlog
        WatchLink.shared.start()   // hands the hub token to the watch app
        HealthSync.shared.start()  // Apple Health -> the hub, and SleepSync after it (docs/HEALTH.md, docs/SLEEP.md)
        LocationTrail.shared.start()  // every position -> the hub's location history (docs/LOCATION.md)
        ElevatorUnlock.shared.start()  // the elevator ride home unlocks the front door (docs/DOOR.md)
        WatchLinkWatch.shared.start()  // logs the watch reconnecting to the phone, an experiment (docs/DOOR.md)
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            DispatchQueue.main.async { application.registerForRemoteNotifications() }
        }
        return true
    }

    func application(_ application: UIApplication,
                     didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushManager.shared.setToken(deviceToken.map { String(format: "%02x", $0) }.joined())
    }

    func application(_ application: UIApplication,
                     didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // No token means no reminder, alarm or answer ever reaches the phone.
        ClientLog.fail("push-register-failed", ["error": error])
    }

    // A silent push: the hub's alarms changed, or the badge did. Either is a wake, and a wake is a chance to put
    // the alarms right (AlarmSync.swift).
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler done: @escaping (UIBackgroundFetchResult) -> Void) {
        AlarmSync.sync("push") { done($0 ? .newData : .noData) }
    }

    // Show the banner even when the app is foregrounded.
    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound, .list])
    }

    // Acting on a reminder from its notification. Anything that isn't one of our buttons — tapping
    // the banner, or swiping it away — deliberately does NOTHING: dismissing is not answering, so the
    // reminder stays outstanding and keeps its badge.
    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        // An answer's notification. Swiped away: read. Tapped: the chat opens on it, and the page marks
        // it read after landing — marking it first can drop an old answer out of the thread it lands in.
        if let mid = response.notification.request.content.userInfo["voice_message_id"] as? String {
            if response.actionIdentifier == UNNotificationDismissActionIdentifier {
                HubAPI.post("/api/voice-messages/read", ["id": mid], done: completionHandler)
            } else {
                PageLaunch.answer.request(mid)
                completionHandler()
            }
            return
        }
        // A permission prompt's button. Checked before the session branch: the prompt carries the
        // session's id too, which is what tapping the banner itself opens.
        if let pid = response.notification.request.content.userInfo["prompt_id"] as? String,
           let decision = ["PROMPT_ALLOW": "allow", "PROMPT_DENY": "deny"][response.actionIdentifier] {
            HubAPI.post("/api/session-prompts/\(pid)/decide", ["decision": decision], done: completionHandler)
            return
        }
        // A handoff (a session's screen waiting on a tap): the banner opens the tap screen itself.
        // Checked before the session branch, since it carries the session's id too.
        if let hid = response.notification.request.content.userInfo["handoff_id"] as? String {
            PageLaunch.handoff.request(hid)
            return completionHandler()
        }
        // A session's finished reply: tapping the banner opens that session on the repos pane.
        if let sid = response.notification.request.content.userInfo["session_id"] as? String {
            PageLaunch.session.request(sid)
            return completionHandler()
        }
        // A published report: tapping the banner opens that page. Checked before the reminder guard,
        // which returns early on any notification without a reminder_id.
        if let rid = response.notification.request.content.userInfo["report_id"] as? String {
            ReportLaunch.shared.request(rid)
            return completionHandler()
        }
        guard let id = response.notification.request.content.userInfo["reminder_id"] as? String else {
            return completionHandler()
        }
        switch response.actionIdentifier {
        // COMPLETE, not clear. `clear` deletes the item: no points, and no record that it happened —
        // which is what Done did until the scoring existed, and why pressing it seemed to do nothing.
        case "REMINDER_DONE":
            HubAPI.post("/api/todos/complete", ["id": id], done: completionHandler)
        case "ALARM_STOP":
            HubAPI.post("/api/todos/complete", ["id": id], done: completionHandler)
        case "ALARM_SNOOZE":
            HubAPI.post("/api/todos/snooze", ["id": id, "minutes": Self.alarmSnoozeMinutes], done: completionHandler)
        default:
            completionHandler()
        }
    }

    // Badge is authoritative from the hub, so re-read it whenever the app comes forward.
    func applicationDidBecomeActive(_ application: UIApplication) {
        HubAPI.refreshBadge()
        // A placed widget holds a CACHED timeline: reinstalling the app does not refresh it, so new
        // widget code — or a changed payload shape — keeps rendering against the old cached entries
        // until the policy date rolls round. Opening the app forces it to regenerate.
        WidgetCenter.shared.reloadAllTimelines()
    }

    // …and again on the way OUT, which is the half that was missing. Opening the app is the moment a
    // widget stops being looked at; LEAVING is the moment it starts, and it is also the moment just
    // after whatever you came in to change. Without this, logging a meal and swiping home left the
    // rings showing pre-meal numbers: the page-driven nudge (core.js nudgeWidgets) is throttled to
    // once a minute and only runs while the page is live on the stream, so a change in that last
    // minute reached the widget only when its own hourly policy came round.
    //
    // Cheap enough to do unconditionally — this is an IPC to WidgetKit, not the fetch. The extension
    // does the work later, on its own schedule.
    func applicationDidEnterBackground(_ application: UIApplication) {
        WidgetCenter.shared.reloadAllTimelines()
    }
}
#endif
