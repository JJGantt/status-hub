import SwiftUI
import WebKit
#if os(iOS)
import AVFoundation      // the alarm claims a .playback session while ringing (see "alarmAudio")
import UIKit
import UserNotifications      // setBadgeCount, driven by the page via the "badge" message handler
import WidgetKit              // reloadAllTimelines — a placed widget caches its timeline
#elseif os(macOS)
import AppKit
#endif

#if os(iOS)
// HOLDING THE SCREEN AWAKE while the app is in front.
//
// This is for the ALARM, not for reading the wall. The hub page is the phone's alarm clock, and it
// rings only while it is running: once the screen locks behind it, its timer stops and the morning is
// the TV's alone. Auto-Lock is what decides that, so the app takes it over rather than leaving the
// alarm to a Settings toggle nobody will remember to set.
//
// iOS restores the idle timer itself when the app leaves the foreground, so passing false is belt
// and braces — but it is what stops a backgrounded StatusHub holding the screen open over whatever
// the user switched to.
// WHETHER A GUIDED ACCESS SESSION IS RUNNING, pushed into the page.
//
// The page cannot find this out for itself: there is no web API for it, and the thing that gives it
// away — Web Audio being silenced — is not measurable from inside the audio graph. It rides the page's
// alarm beacon, which is how the night-before setup (open, in Guided Access) is checked from the hub
// log.
//
// Pushed on every page load AND on the system notification, because a session can start or end while
// the page sits there untouched — which is exactly what happens on the nights this is for.
final class GuidedAccess {
    static let shared = GuidedAccess()
    private weak var web: WKWebView?
    private init() {
        NotificationCenter.default.addObserver(
            self, selector: #selector(changed),
            name: UIAccessibility.guidedAccessStatusDidChangeNotification, object: nil)
    }
    func attach(_ w: WKWebView) { web = w; push() }
    @objc private func changed() { push(); AlarmSync.sync("guided") }
    func push() {
        let on = UIAccessibility.isGuidedAccessEnabled
        let js = "window.__guidedAccess=\(on);"
            + "document.dispatchEvent(new CustomEvent('hub:guidedaccess',{detail:\(on)}));"
        DispatchQueue.main.async { self.web?.evaluateJavaScript(js, completionHandler: nil) }
    }
}

// THE SYSTEM TAKING THE AUDIO SESSION, told to the page. A timer or alarm going off, Siri or a call
// interrupts the session under a recording the page is making, and the page cannot see that for
// itself: the capture track can stay `live`, and the page may never be hidden (a timer's alert sits
// over it). `hub:audiointerrupt` carries `{began, reason}`; the recorder pauses a command on `began`
// and carries on into it when the interruption ends (makeRecorder in voiceagent.js).
final class AudioInterruption {
    static let shared = AudioInterruption()
    private weak var web: WKWebView?
    private init() {
        NotificationCenter.default.addObserver(
            self, selector: #selector(changed(_:)),
            name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance())
    }
    func attach(_ w: WKWebView) { web = w }
    @objc private func changed(_ note: Notification) {
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt ?? 0
        let began = AVAudioSession.InterruptionType(rawValue: raw) == .began
        let reason = note.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt ?? 0
        let js = "document.dispatchEvent(new CustomEvent('hub:audiointerrupt',{detail:{began:\(began),reason:\(reason)}}));"
        DispatchQueue.main.async { self.web?.evaluateJavaScript(js, completionHandler: nil) }
    }
}

// THE ALARM BORROWS THE AUDIO SESSION AND HANDS BACK WHAT IT FOUND (see "alarmAudio" below).
//
// Giving it back means restoring the category, and ONLY that. WebKit sets `.playAndRecord` itself when
// the page opens the microphone, so leaving the alarm's `.playback` in place made every capture after
// an alarm run under a category that forbids recording. The category, mode and options are taken when
// the alarm claims the session and put back when it lets go; a release with nothing claimed does nothing.
// From behind another app iOS refuses a category that does not mix, for the giving back as for the claim, so
// there it goes back in its mixing form (`AlarmClaim.mixing`). Waiting for the app to come to the front
// instead would stop whatever is playing the moment it is opened.
//
// It does NOT deactivate the session. WebKit keeps its own idea of whether the session is active and
// does not re-activate one it believes is already up, so a session switched off behind its back gives
// the next capture silence. That stayed hidden while the page held its microphone open all the time —
// a deactivation with a capture running is refused — and surfaced the moment the mic began opening
// only to record: the first taps after a ring recorded nothing.
enum AlarmAudio {
    private static var found: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?

    private static func refused(_ e: Error) -> Bool { (e as NSError).code == AVAudioSession.ErrorCode.cannotInterruptOthers.rawValue }

    static func hold(_ on: Bool) {
        let s = AVAudioSession.sharedInstance()
        if on {
            if found == nil { found = (s.category, s.mode, s.categoryOptions) }
            do {
                let how = try AlarmClaim.claim(refused: refused) {
                    try s.setCategory(.playback, mode: .default, options: $0 ? [.mixWithOthers] : [])
                    try s.setActive(true)
                }
                if how == .mixed { ClientLog.warn("alarm-audio-mixed") }
            } catch { ClientLog.fail("alarm-audio-failed", ["step": "claim", "error": error]) }
        } else {
            guard let (category, mode, options) = found else { return }
            found = nil
            let was: [String: Any] = ["category": category.rawValue, "mode": mode.rawValue, "options": options.rawValue]
            do {
                let how = try AlarmClaim.claim(refused: refused) {
                    let to = $0 ? AlarmClaim.mixing(category: category.rawValue, options: options.rawValue) : (category.rawValue, options.rawValue)
                    try s.setCategory(.init(rawValue: to.0), mode: mode, options: .init(rawValue: to.1))
                }
                if how == .mixed { ClientLog.warn("alarm-audio-restored-mixed", was) }
            } catch { ClientLog.fail("alarm-audio-failed", was.merging(["step": "restore", "error": error]) { _, b in b }) }
        }
    }
}

// WHETHER THE APP IS IN FRONT, pushed into the page. WebKit keeps reporting the page `visible` for
// as long as iOS lets the backgrounded app run, so `document.visibilityState` cannot tell a page on
// screen from one behind YouTube. The heard-you pop asks this before it plays (voiceagent.js), because
// a media element's playback session pauses whatever other app is playing.
final class AppActive {
    static let shared = AppActive()
    private weak var web: WKWebView?
    private var active = true
    func attach(_ w: WKWebView) { web = w; push() }
    func set(_ on: Bool) { active = on; push() }
    private func push() {
        let js = "window.__appActive=\(active);"
        DispatchQueue.main.async { self.web?.evaluateJavaScript(js, completionHandler: nil) }
    }
}

enum StayAwake {
    static func apply(_ on: Bool) {
        UIApplication.shared.isIdleTimerDisabled = on
    }
}
#endif

@main
struct StatusHubApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate   // APNs registration (see Push.swift)
    @Environment(\.scenePhase) private var scenePhase
    #endif
    var body: some Scene {
        WindowGroup {
            HubWebView()
                .preferredColorScheme(.dark)
                // Without this, SwiftUI's default keyboard-avoidance shrinks the WHOLE WebView's frame
                // when the on-screen keyboard shows (e.g. tapping the chat input) — which shrinks
                // window.innerHeight inside the page and makes wall.js's resize-driven fit() bake in
                // that transient size. It doesn't reliably restore when the keyboard dismisses (the wall
                // reads a few points smaller after switching to chat and back). The web page's own
                // focused-input scroll-into-view already handles the keyboard; the native layer doesn't
                // need to resize around it too.
                .ignoresSafeArea(.keyboard, edges: .bottom)
            #if os(iOS)
                // statushub://record (the Record widget) → the navbar microphone's recorder, straight into
                // "listening".
                .onOpenURL { url in
                    guard url.scheme == "statushub" else { return }
                    if url.host == "record" { RecordLaunch.shared.request() }
                    // statushub://item/<id> — the widget's "open this one". The id is the path.
                    if url.host == "item" {
                        let id = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
                        if !id.isEmpty { ItemLaunch.shared.request(id) }
                    }
                    // statushub://pane/<name> — a widget tapped anywhere but a row. Each widget names
                    // the pane it depicts, so tapping it lands there instead of on whatever pane
                    // happened to be open last.
                    // statushub://repo/<path> — a repo widget row. The widget has no microphone, so
                    // it hands the choice over and the app records the opening message.
                    // statushub://report/<id> — tapping a report's notification.
                    if url.host == "report" {
                        let id = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
                        if !id.isEmpty { ReportLaunch.shared.request(id) }
                    }
                    if url.host == "repo" {
                        let path = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
                        if !path.isEmpty { RepoLaunch.shared.request(path) }
                    }
                    if url.host == "pane" {
                        let name = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
                        if !name.isEmpty { PaneLaunch.shared.request(name) }
                    }
                }
                // From the scene rather than from the app delegate: this app is a SwiftUI `WindowGroup`,
                // so it is scene-based, and UIKit does not promise to call `applicationDidBecomeActive`
                // in a scene-based app. `scenePhase` is the supported signal here.
                .onChange(of: scenePhase) { _, phase in
                    StayAwake.apply(phase == .active)
                    AppActive.shared.set(phase == .active)
                    if phase == .active { ClientLog.flush() }
                    if phase == .active { AlarmSync.sync("front", mayPrompt: true) }
                    if phase == .active { LocationTrail.shared.fix() }  // a point per use (docs/LOCATION.md)
                }
                .task { StayAwake.apply(true) }
            #endif
            #if os(macOS)
                // Landscape: the Mac app renders the wall (?mode=mac) — the TV dashboard + a docked chat
                // side panel — so it wants width, unlike the phone-shaped iOS build.
                .frame(minWidth: 1040, idealWidth: 1440, minHeight: 660, idealHeight: 900)
            #endif
        }
        #if os(macOS)
        // .contentMinSize (not .contentSize): only enforce the frame's minWidth/minHeight floor. .contentSize .contentSize
        // continuously re-derives the window size from the content's reported "ideal" size on every SwiftUI
        // re-render — since HubWebView is an opaque WKWebView wrapper, that re-derivation rides on AppKit's
        // fitting-size computation for the wrapped view rather than our fixed idealWidth/idealHeight, so
        // interactions that change the web content's internal layout (e.g. collapsing the chat sidebar) could
        // nudge the actual NSWindow a few points smaller. The wall already fits itself to whatever size the
        // window is (wall.js); the window shouldn't be re-fit to the wall in turn.
        .windowResizability(.contentMinSize)
        #endif
    }
}

#if os(iOS)
// Bridges an "open this item" launch (the widget's ↗ option, or statushub://item/<id>) to the loaded
// web hub: asks the to-do pane to show that item in full, body and all. Polled, because
// the request can arrive before the web content has mounted on a cold launch.
// Bridges statushub://pane/<name> to the loaded web hub: scrolls the phone's swipe panes to the named
// one. Polled, because a cold launch can deliver the URL before the page has
// mounted the pane machinery.
// Bridges statushub://repo/<path> to the loaded web hub: lands on the repos pane and starts dictating
// the opening message for that project. Polled, because a cold launch can deliver
// the URL before the page has mounted.
final class RepoLaunch {
    static let shared = RepoLaunch()
    weak var webView: WKWebView?
    private var pendingPath: String?

    func request(_ path: String) { pendingPath = path; fire() }
    func fireIfPending() { if pendingPath != nil { fire() } }

    private func fire(retries: Int = 12) {
        guard let path = pendingPath, let wv = webView else { return }
        wv.evaluateJavaScript("!!(window.__startRepoSession)") { [weak self] ready, _ in
            guard let self, self.pendingPath != nil else { return }
            if (ready as? Bool) == true {
                self.pendingPath = nil
                // JSON-encoded: a filesystem path can carry quotes and must never become JS syntax.
                let arg = String(data: (try? JSONSerialization.data(withJSONObject: [path])) ?? Data(), encoding: .utf8) ?? "[\"\"]"
                wv.evaluateJavaScript("window.__startRepoSession(\(arg)[0])", completionHandler: nil)
            } else if retries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.fire(retries: retries - 1) }
            }
        }
    }
}

// A tapped notification that opens something on the page: a session's reply opens that session on the
// sessions pane (`__showSession`), an orchestrator answer opens the chat sheet on that answer
// (`__showAnswer`). The page decides what each means. Polled, because a tap can
// cold-launch the app before the page has mounted.
final class PageLaunch {
    static let session = PageLaunch("__showSession")
    static let answer = PageLaunch("__showAnswer")
    static let handoff = PageLaunch("__openHandoff")
    weak var webView: WKWebView?
    private let fn: String
    private var pendingId: String?
    private init(_ fn: String) { self.fn = fn }

    func request(_ id: String) { pendingId = id; fire() }
    func fireIfPending() { if pendingId != nil { fire() } }

    private func fire(retries: Int = 12) {
        guard let id = pendingId, let wv = webView else { return }
        wv.evaluateJavaScript("!!(window.\(fn))") { [weak self] ready, _ in
            guard let self, self.pendingId != nil else { return }
            if (ready as? Bool) == true {
                self.pendingId = nil
                let arg = String(data: (try? JSONSerialization.data(withJSONObject: [id])) ?? Data(), encoding: .utf8) ?? "[\"\"]"
                wv.evaluateJavaScript("window.\(self.fn)(\(arg)[0])", completionHandler: nil)
            } else if retries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.fire(retries: retries - 1) }
            }
        }
    }
}

// statushub://report/<id> — a write-up published by a dispatched session, opened from its push.
//
// Preferred path: hand it to a hub page with a Reports pane (`__showReport`), which opens the report in
// a sandboxed frame. The phone page has none — its right-hand pane is the TV Guide — so there this
// falls through to the fallback after its retries.
//
// Fallback: navigate the web view to /report/<id> outright. That is what happens if the page never
// mounts the bridge — the phone page, an older hub — and it is why the web view enables
// back/forward gestures: a top-level report has to be escapable too.
final class ReportLaunch {
    static let shared = ReportLaunch()
    weak var webView: WKWebView?
    private var pendingId: String?

    func request(_ id: String) { pendingId = id; fire() }
    func fireIfPending() { if pendingId != nil { fire() } }

    private func fire(retries: Int = 12) {
        guard let id = pendingId, let wv = webView else { return }   // no web view yet → stay pending
        // `reports.id` is a text primary key, usually a uuid but not guaranteed to be one, so it is
        // ENCODED rather than filtered — stripping characters would turn a valid id into a 404.
        guard !id.isEmpty else { pendingId = nil; return }
        wv.evaluateJavaScript("!!(window.__showReport)") { [weak self] ready, _ in
            guard let self, self.pendingId != nil else { return }
            if (ready as? Bool) == true {
                self.pendingId = nil
                // JSON-encoded: an id is data and must never become JS syntax. Same shape as RepoLaunch.
                let arg = String(data: (try? JSONSerialization.data(withJSONObject: [id])) ?? Data(), encoding: .utf8) ?? "[\"\"]"
                wv.evaluateJavaScript("window.__showReport(\(arg)[0])", completionHandler: nil)
            } else if retries > 0 {
                // Cold launch: the push can arrive before the page has mounted. Same poll as RepoLaunch.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.fire(retries: retries - 1) }
            } else if let esc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
                      let url = URL(string: Auth.host + "/report/" + esc) {
                self.pendingId = nil
                wv.load(URLRequest(url: url))
            } else {
                self.pendingId = nil
            }
        }
    }
}

final class PaneLaunch {
    static let shared = PaneLaunch()
    weak var webView: WKWebView?
    private var pendingName: String?

    func request(_ name: String) { pendingName = name; fire() }
    func fireIfPending() { if pendingName != nil { fire() } }

    private func fire(retries: Int = 12) {
        guard let name = pendingName, let wv = webView else { return }
        wv.evaluateJavaScript("!!(window.__showPane)") { [weak self] ready, _ in
            guard let self, self.pendingName != nil else { return }
            if (ready as? Bool) == true {
                self.pendingName = nil
                let safe = name.filter { $0.isLowercase && $0.isLetter }
                wv.evaluateJavaScript("window.__showPane('\(safe)')", completionHandler: nil)
            } else if retries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.fire(retries: retries - 1) }
            }
        }
    }
}

final class ItemLaunch {
    static let shared = ItemLaunch()
    weak var webView: WKWebView?
    private var pendingID: String?

    func request(_ id: String) { pendingID = id; fire() }
    func fireIfPending() { if pendingID != nil { fire() } }

    private func fire(retries: Int = 12) {
        guard let id = pendingID, let wv = webView else { return }
        wv.evaluateJavaScript("!!(window.__showItem)") { [weak self] ready, _ in
            guard let self, self.pendingID != nil else { return }
            if (ready as? Bool) == true {
                self.pendingID = nil
                // JSON-encoded so an id can never break out of the string literal.
                let arg = String(data: (try? JSONSerialization.data(withJSONObject: [id])) ?? Data(), encoding: .utf8) ?? "[\"\"]"
                wv.evaluateJavaScript("window.__showItem(\(arg)[0])", completionHandler: nil)
            } else if retries > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.fire(retries: retries - 1) }
            }
        }
    }
}

/// Bridges a launch into recording (statushub://record, HubVoiceIntent) to the page: starts the navbar
/// microphone's own recorder (`window.__startVoiceCommand`), so the app opens straight into "listening". When
/// it asks and when it gives up is RecordLaunchRule; every launch ends as a recording or a client-log line.
@MainActor
final class RecordLaunch {
    static let shared = RecordLaunch()
    weak var webView: WKWebView?
    private var rule: RecordLaunchRule?
    private var ticking = false
    private var asking = false

    func request() {
        rule = RecordLaunchRule(now: Date(), starts: NativeRec.shared.starts)
        step()
    }
    func pageLoaded() { rule?.pageLoaded(); if rule != nil { step() } }
    /// The recording it asked for was tapped off before the microphone opened: not a failed launch.
    func calledOff() {
        guard rule != nil else { return }
        rule = nil
        ClientLog.note("recordlaunch-left", ["why": "tapped off before the microphone opened"])
    }

    private func step() {
        guard var r = rule else { return }
        let next = r.step(now: Date(), active: UIApplication.shared.applicationState == .active,
                          recording: NativeRec.shared.isRecording, starts: NativeRec.shared.starts)
        rule = r
        switch next {
        case .started: rule = nil; return
        case .left(let why): rule = nil; ClientLog.note("recordlaunch-left", ["why": why]); return
        case .failed(let why): rule = nil; ClientLog.fail("recordlaunch-failed", ["error": why]); return
        case .ask: ask()
        case .wait: break
        }
        again()
    }

    /// Steps every quarter second, only while a launch is unfinished: the page cannot say when it is ready
    /// before it has loaded.
    private func again() {
        guard !ticking else { return }
        ticking = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.ticking = false; self.step() }
    }

    /// The page answers false when it cannot take it now (about to reload itself after a deploy).
    private func ask() {
        guard !asking, let wv = webView else { return }
        asking = true
        wv.evaluateJavaScript("typeof window.__startVoiceCommand === 'function' && window.__startVoiceCommand() === true") { [weak self] taken, _ in
            guard let self else { return }
            self.asking = false
            self.rule?.answered(taken: (taken as? Bool) == true, now: Date())
        }
    }
}
#endif

// Thin WKWebView wrapper around the web hub (Auth.host). The app is now a shell over the web UI so
// every surface shares one codebase. Auth: pre-seed the `hub` cookie from the saved token (the same
// value the web login sets) so an already-set-up install opens straight in; with no saved password
// the web app's own /login page appears in the web view and sets the cookie itself. The mic is
// auto-granted so the in-page voice FAB works (the OS still gates it once via the system prompt).
struct HubWebView {
    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
        func webView(_ webView: WKWebView,
                     requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                     initiatedByFrame frame: WKFrameInfo,
                     type: WKMediaCaptureType,
                     decisionHandler: @escaping (WKPermissionDecision) -> Void) {
            // The hub's own page: no nested prompt. Any other page asks him.
            decisionHandler(HubOrigin.isHub(origin) && HubOrigin.isHub(frame.securityOrigin) ? .grant : .prompt)
        }

        // A link that asks for a new window goes to the system browser. There is one web view and it
        // is the hub, so there is no window to open — and the page marks every link it cannot afford
        // to follow in place this way (`target=_blank`: a session's reply, cards/repos.js), because
        // followed in place it would replace the hub with no way back. Unimplemented, WebKit drops
        // such a tap in silence.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = navigationAction.request.url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                #if os(iOS)
                UIApplication.shared.open(url)
                #else
                NSWorkspace.shared.open(url)
                #endif
            }
            return nil
        }

        // JS dialog panels. WKWebView suppresses window.alert/confirm/prompt (confirm returns false)
        // unless these WKUIDelegate methods are implemented — which silently broke every in-page button
        // gated on a confirm() (commit, delete, reset context). Present them as native dialogs instead.
        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            #if os(iOS)
            guard let vc = Self.topVC() else { completionHandler(); return }
            let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            vc.present(a, animated: true)
            #elseif os(macOS)
            let a = NSAlert(); a.messageText = message; a.addButton(withTitle: "OK"); a.runModal(); completionHandler()
            #endif
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            #if os(iOS)
            guard let vc = Self.topVC() else { completionHandler(false); return }
            let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
            vc.present(a, animated: true)
            #elseif os(macOS)
            let a = NSAlert(); a.messageText = message
            a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
            completionHandler(a.runModal() == .alertFirstButtonReturn)
            #endif
        }

        func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                     defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                     completionHandler: @escaping (String?) -> Void) {
            #if os(iOS)
            guard let vc = Self.topVC() else { completionHandler(defaultText); return }
            let a = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            a.addTextField { $0.text = defaultText }
            a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
            a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(a.textFields?.first?.text) })
            vc.present(a, animated: true)
            #elseif os(macOS)
            let a = NSAlert(); a.messageText = prompt
            a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
            let tf = NSTextField(frame: NSRect(x: 0, y: 0, width: 240, height: 24)); tf.stringValue = defaultText ?? ""
            a.accessoryView = tf
            completionHandler(a.runModal() == .alertFirstButtonReturn ? tf.stringValue : nil)
            #endif
        }

        #if os(iOS)
        // Topmost presented view controller to anchor the dialogs on.
        static func topVC() -> UIViewController? {
            let root = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .flatMap { $0.windows }
                .first { $0.isKeyWindow }?.rootViewController
            var vc = root
            while let p = vc?.presentedViewController { vc = p }
            return vc
        }
        #endif

        #if os(iOS)
        // Once the authenticated hub has loaded, hand the web view to PushManager so it can register
        // the APNs token via a same-origin (cookie-authed) fetch.
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            MainActor.assumeIsolated { signIn.pageLoaded(webView.url) }
            CrashReport.step("page-loaded")
            PushManager.shared.attach(webView)
            GuidedAccess.shared.attach(webView)   // the page cannot see this for itself; its beacon reports it
            AlarmSync.attach(webView)             // the alarms iOS rings, which the page leaves to it
            AudioInterruption.shared.attach(webView)   // nor this: a recording pauses through it
            AppActive.shared.attach(webView)           // nor this: WebKit reports `visible` while backgrounded
            RecordLaunch.shared.pageLoaded()      // statushub://record cold launch → start the recorder
            ItemLaunch.shared.fireIfPending()     // statushub://item/<id> cold launch → open that item
            PaneLaunch.shared.fireIfPending()     // statushub://pane/<name> cold launch → land there
            RepoLaunch.shared.fireIfPending()     // statushub://repo/<path> cold launch → dictate there
            ReportLaunch.shared.fireIfPending()   // statushub://report/<id> cold launch → open it
            PageLaunch.session.fireIfPending()   // a session-reply notification cold launch → land on it
            PageLaunch.answer.fireIfPending()    // an answer notification cold launch → land on the answer
            PageLaunch.handoff.fireIfPending()   // a handoff notification cold launch → its tap screen
        }

        // WebKit's process for the page ended: taken for memory while the app is behind others, or crashed.
        // Unimplemented, WebKit reloads the page by itself and says nothing, so a recording the reload then
        // drops (`nativerec-orphaned`) has no cause. When to load again is PageProcessRule.swift.
        private var pageProcess = PageProcessRule()
        let signIn = MainActor.assumeIsolated { SignIn() }
        private var pageWaiting: NSObjectProtocol?
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            let active = UIApplication.shared.applicationState == .active
            let recording = MainActor.assumeIsolated { NativeRec.shared.isRecording }
            let step = pageProcess.ended(now: Date(), active: active)
            let fields: [String: Any] = ["active": active, "recording": recording, "step": String(describing: step)]
            // Behind other apps with nothing recording it costs nothing but the load on return.
            if step == .giveUp { ClientLog.fail("page-process-ended", fields) }
            else if active || recording { ClientLog.warn("page-process-ended", fields) }
            else { ClientLog.note("page-process-ended", fields) }
            if step == .reload { webView.reload(); return }
            guard pageWaiting == nil else { return }
            pageWaiting = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification,
                                                                 object: nil, queue: .main) { [weak self, weak webView] _ in
                if let o = self?.pageWaiting { NotificationCenter.default.removeObserver(o) }
                self?.pageWaiting = nil
                webView?.reload()
            }
        }
        #endif

        // The page tells us the icon badge count directly. Clearing a reminder happens INSIDE the web
        // view, so natively we'd otherwise never know — and the server's badge-only push can't be
        // relied on to tell us either, since iOS throttles background pushes and in practice drops
        // them. This is a local call, so the badge updates the instant the row is cleared.
        func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
            guard HubOrigin.isHub(message.frameInfo.securityOrigin) else { return }
            #if os(iOS)
            switch message.name {
            case "badge":
                guard let n = message.body as? NSNumber else { return }
                DispatchQueue.main.async { UNUserNotificationCenter.current().setBadgeCount(n.intValue) }
            case "elevator":
                // The elevator pane just mounted, came back into view, or flipped an unlock switch: re-read
                // the switches and hand it the live state now (Sources/ElevatorUnlock.swift).
                DispatchQueue.main.async { MainActor.assumeIsolated { ElevatorUnlock.shared.pageAsked() } }
            case "workoutSet":
                // A set landed while the page is open: launch the watch app into its workout hold.
                guard let at = message.body as? String else { return }
                DispatchQueue.main.async { WatchWorkout.setLogged(at: at) }
            case "reloadWidgets":
                // The page saw the numbers move. A widget can't notice that on its own — it only
                // redraws when its timeline is rebuilt — so rebuild it now rather than leaving it
                // showing whatever it fetched last.
                DispatchQueue.main.async { WidgetCenter.shared.reloadAllTimelines() }
            case "alarmAudio":
                // A WEB PAGE CANNOT ESCAPE THE MUTE SWITCH BY ITSELF. WKWebView audio plays under
                // whatever session the app holds, and this app set none — so it ran ambient, which
                // the ring/silent switch silences. Measured: an alarm flashed on screen with its
                // AudioContext reporting `running` and made no sound at all. `.playback` is the
                // category that ignores the switch, and claiming it is the only way the page's beeps
                // are reliably audible.
                //
                // Held ONLY while ringing and given straight back, because `.playback` cannot record
                // and the voice features here do. A session taken for the whole run would trade the
                // alarm for the microphone.
                let on = (message.body as? NSNumber)?.boolValue ?? false
                DispatchQueue.main.async { AlarmAudio.hold(on) }
            case "alarmHold":
                // The page's alarms changed, or one was answered on it (alarmclock.js `nativeAlarm`).
                guard let body = message.body as? [String: Any] else { return }
                if let key = body["stop"] as? String { AlarmSync.stop(key) } else { AlarmSync.sync("page") }
            case "openURL":
                // A link in a reply, handed over by the page (`shared.js`) rather than left to
                // `target=_blank` and `createWebViewWith` below, which the user's taps never reached.
                guard let str = message.body as? String, let url = URL(string: str),
                      ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
                DispatchQueue.main.async { UIApplication.shared.open(url) }
            case "liveMic":
                // The Stream button in Utilities: the capture is native (LiveMic.swift), the page only asks.
                let body = message.body
                DispatchQueue.main.async { LiveMic.shared.handle(body) }
            case "nativeRec":
                // The page's mic buttons record natively so a recording survives leaving the app (NativeRec.swift).
                let body = message.body
                DispatchQueue.main.async { MainActor.assumeIsolated { NativeRec.shared.handle(body) } }
            default: break
            }
            #endif
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    fileprivate func build(_ coordinator: Coordinator) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(coordinator, name: "badge")          // page -> native badge updates
        cfg.userContentController.add(coordinator, name: "reloadWidgets")  // page -> refresh the widget
        cfg.userContentController.add(coordinator, name: "alarmAudio")     // page -> claim a .playback session while ringing
        #if os(iOS)
        cfg.userContentController.add(coordinator, name: "alarmHold")      // page -> the alarms iOS holds
        cfg.userContentController.add(coordinator, name: "liveMic")        // page -> stream the microphone to the watch
        cfg.userContentController.add(coordinator, name: "nativeRec")      // page -> record a command natively
        cfg.userContentController.add(coordinator, name: "openURL")        // page -> open a reply's link in Safari
        cfg.userContentController.add(coordinator, name: "workoutSet")     // page -> a set landed; start the watch's workout
        cfg.userContentController.add(coordinator, name: "elevator")       // page -> send the elevator pane its state now
        cfg.userContentController.add(coordinator.signIn, name: SignIn.name)   // login page -> the password it was given
        cfg.userContentController.addUserScript(SignIn.script)
        cfg.userContentController.addScriptMessageHandler(ClipboardRead(), contentWorld: .page, name: ClipboardRead.name)   // page -> read the clipboard for Paste
        #endif
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.websiteDataStore = .default()          // persistent cookies → stays signed in across launches
        #if os(iOS)
        cfg.allowsInlineMediaPlayback = true       // iOS-only knob
        #endif
        let wv = WKWebView(frame: .zero, configuration: cfg)
        // A report is the first thing in this app you navigate AWAY from the dashboard to read,
        // so leaving it has to be possible without hunting for a control.
        wv.allowsBackForwardNavigationGestures = true
        wv.uiDelegate = coordinator
        wv.navigationDelegate = coordinator
        #if os(iOS)
        ItemLaunch.shared.webView = wv     // …and so can statushub://item/<id>
        PaneLaunch.shared.webView = wv     // …and statushub://pane/<name>
        RepoLaunch.shared.webView = wv     // …and statushub://repo/<path>
        ReportLaunch.shared.webView = wv   // …and statushub://report/<id>
        PageLaunch.session.webView = wv    // …and a tapped session-reply notification
        PageLaunch.answer.webView = wv     // …and a tapped answer notification
        PageLaunch.handoff.webView = wv    // …and a tapped handoff notification
        MainActor.assumeIsolated { LiveMic.shared.web = wv }   // so the live mic can report its state to the page
        MainActor.assumeIsolated { NativeRec.shared.web = wv } // and the native recorder can hand back its clip
        MainActor.assumeIsolated { RecordLaunch.shared.webView = wv }   // so a launch into recording can drive this web view
        MainActor.assumeIsolated { ElevatorUnlock.shared.web = wv } // and the elevator watch can feed its pane
        #endif
        #if os(iOS)
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.isOpaque = false
        #endif
        #if os(macOS)
        let url = URL(string: Auth.host + "/?mode=mac")!   // landscape wall + docked chat side panel
        #else
        let url = URL(string: Auth.host)!
        #endif
        let req = URLRequest(url: url)
        if let token = Auth.token(), let host = url.host,
           let cookie = HTTPCookie(properties: [
               .domain: host, .path: "/", .name: "hub", .value: token,
               .secure: "TRUE", .expires: Date(timeIntervalSinceNow: 60 * 60 * 24 * 3650),
           ]) {
            wv.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) { _ = wv.load(req) }
        } else {
            _ = wv.load(req)
        }
        return wv
    }
}

#if os(iOS)
extension HubWebView: UIViewRepresentable {
    func makeUIView(context: Context) -> WKWebView { build(context.coordinator) }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
#else
extension HubWebView: NSViewRepresentable {
    func makeNSView(context: Context) -> WKWebView { build(context.coordinator) }
    func updateNSView(_ nsView: WKWebView, context: Context) {}
}
#endif
