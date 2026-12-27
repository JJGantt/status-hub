import Foundation
import WatchKit

/// The prompt page's state: the shared thread, the hub command in flight, and the tool calls of
/// whatever hub command is running.
@MainActor
final class Chat: ObservableObject {
    /// One per app, so the Record control's intent can reach the screen (WatchWidgets/RecordIntent.swift).
    static let shared = Chat()

    enum Failure: Equatable {
        case noToken
        case micDenied
        case message(String)
    }

    @Published private(set) var thread: [Message] = [] {
        // Every way a row arrives (a frame, an answer, a load after the app was away) ends here.
        didSet { SpokenCommands.shared.consider(thread) }
    }
    /// What home draws: the last `window` rows, after any unread answer older than them (`held`). The
    /// hub sends forty rows; laying all of them out is what made swiping onto the page lag, and a wrist
    /// rarely reads past the last few exchanges.
    var recent: [Message] { held + thread.suffix(shownCount) }
    /// How many of the thread's rows are laid out: `window`, or further back while home is not following,
    /// so the row at the top stays laid out (`keepFrom`).
    private var shownCount: Int {
        guard let keepFrom, let i = thread.firstIndex(where: { $0.id == keepFrom }) else { return window }
        return max(window, thread.count - i)
    }
    /// **The first row laid out when home stopped following.** Nothing drops off the top of the window
    /// then: a row arriving at the bottom would otherwise push the oldest one out above the screen, and
    /// everything on it would shift up by that row's height. Let go when home follows again.
    @Published private var keepFrom: String?
    /// **How many rows home lays out**: `windowStep` (five exchanges) at rest, a step more each time the user
    /// scrolls to the top (`showMore`), back to one step whenever the page lands on the newest again or
    /// leaves the screen. Never past what the hub sent.
    @Published private(set) var window = Chat.windowStep
    static let windowStep = 10
    /// There are rows above the window to lay out.
    var hasMore: Bool { thread.count > window }
    func showMore() {
        guard hasMore else { return }
        window += Self.windowStep
        Hub.log("thread-more", ["window": window, "rows": thread.count])
        hold()
    }
    /// Back to one step — or as far back as the answer home is asked to land on, so a notification
    /// opened on an older answer still finds it laid out.
    func resetWindow() {
        let reach = landOn.flatMap { id in thread.lastIndex { $0.id == id } }.map { thread.count - $0 } ?? 0
        let next = max(Self.windowStep, reach)
        guard window != next else { return }
        window = next
        hold()
    }
    /// Unread answers older than the window, each after the words that asked for it: the hub sends every
    /// unread answer however old. Kept until the page leaves the screen even once read, so an answer
    /// does not vanish from under the user the moment it counts as read.
    @Published private(set) var held: [Message] = []
    /// Answers flagged worth reading that no surface has shown yet, oldest first (docs/WATCH.md, "Unread
    /// answers").
    var unread: [Message] {
        thread.filter { $0.role == "assistant" && $0.needs_read == true && $0.read_at == nil && !readHere.contains($0.id) }
    }
    /// The answer home lands on (the dot, or an answer's notification opened); nil lands on the newest.
    /// **One landing, not a tether**: the user's own scroll (`releaseLanding`) or the next command's words
    /// take it back, and from then on the page lands on the newest like any other.
    @Published private(set) var landOn: String?
    /// Counts each request to land, so a second one on the same answer still moves the view.
    @Published private(set) var landings = 0
    /// Home's view is on the newest message (`HomeView`): landed there and not scrolled since, or resting
    /// at the very end. Not following, the window keeps its top row (`keepFrom`).
    var following = true {
        didSet {
            guard following != oldValue else { return }
            keepFrom = following ? nil : thread.suffix(shownCount).first?.id
        }
    }
    /// Home is on screen, in front, with the wrist up (`HomeView.attend`). The read rule's test.
    var looking = false {
        didSet {
            guard looking != oldValue else { return }
            if looking { lookBegan = Date() }
            // A look spent entirely on a stale thread: kept until the thread catches up, which says whether
            // it missed anything. Not when the thread went stale after the look began — that is the app
            // leaving the screen, not the user reading something old. Nor at launch, before the first load:
            // nothing old was on screen, so there is nothing a catch-up could show was missed.
            else if !current, let since = staleSince, since <= lookBegan, staleLook == nil { staleLook = (thread.last?.id, since) }
        }
    }
    /// **The thread is known to be current**: a load has succeeded since the app was last in the background
    /// or its stream last dropped. Until then home dims the thread and turns a spinner in the top strip,
    /// so what is on screen is never taken for the latest, and a scroll over it is not reading (`HomeView`).
    @Published private(set) var current = false
    /// When `stale()` last ran; nil at launch, when the thread has never been loaded at all.
    private var staleSince: Date?
    private var lookBegan = Date.distantPast
    private var staleLook: (last: String?, since: Date)?

    /// What is on screen can no longer be trusted to be the latest: the app went to the background, or the
    /// stream dropped.
    func stale() {
        guard current else { return }
        current = false
        staleSince = Date()
    }
    /// Home is the page showing and the app is not in the background, wrist up or down
    /// (`HomeView.attend`). An answer's notification arriving now is not shown: the answer is in front
    /// of the user, or is what the next raise shows. Not `looking`: the scene drops to `inactive` in the
    /// same second an answer lands while the user is still reading, so a wrist-up test, even with a grace
    /// window, misses exactly the case it exists for.
    var homeOpen = false
    /// Read on this watch, kept so the mark goes the moment it is read rather than at the next reload.
    @Published private var readHere: Set<String> = []
    private var owedReads = OwedReads()
    /// What the hub heard of each command still running, oldest first, shown until it lands in the
    /// thread: this watch's own, and those sent from anywhere else (the hub's `request` frames).
    @Published private(set) var pending: [String] = []
    /// Commands from other devices, by request id, from the hub's `request` frames and /api/voice-pending:
    /// the words, or nil while the hub is still hearing them. A listener's capture is left out (it may be
    /// room noise) until the worker takes it up.
    private var others: [(id: String, words: String?)] = [] { didSet { recount() } }
    /// This watch's own requests as the hub named them, request id -> msgId: a frame naming one is the
    /// command already shown here, so it only fills in that command's words.
    private var mine: [String: String] = [:]
    /// A command is on its way or running. Any number can be: firing one blocks nothing.
    @Published private(set) var waiting = false
    @Published private(set) var failure: Failure?
    /// Tool calls of the hub command running now, and what the model says between them, as the worker
    /// reports them. The hub does not store them, so they show while a command runs and clear when the
    /// next starts or this one finishes.
    @Published private(set) var activity: [ActivityLine] = []
    /// Set by the complication's statushub://record and by the Record control; home starts recording
    /// once it is on screen. It carries WHEN it was asked for: a request that nothing consumed (the app
    /// was not in front, the watch went back to its face) must not start a recording minutes later, on
    /// whatever raise of the wrist happens to bring the app back.
    @Published var recordRequested = false
    private(set) var requestedAt = Date.distantPast
    /// Which press flow the launcher asked for (`Capture.Flow`): each watch-face complication has its own.
    private(set) var requestedFlow = Capture.Flow.standard
    /// The launcher was the Hub Fast complication: the command it records takes the fast route.
    private(set) var requestedFast = false
    /// The recording under way was started for the fast route; its clip says so when it stops.
    private var recordingFast = false
    /// The launcher was the Hub Speak complication: the command's replies are read aloud.
    private(set) var requestedSpeak = false
    private var recordingSpeak = false
    static let requestWindow: TimeInterval = 20

    private let capture = Capture.shared
    /// **Commands can overlap.** Each is sent and waited on by itself. Kept across a retry: the clip
    /// until its command has run, the msgId so a resend cannot enqueue twice, and the request id once
    /// known, after which a retry only waits again.
    private struct Command {
        var msgId = UUID().uuidString
        var clip: Recorder.Clip?
        var requestId: String?
        var words: String?
        /// The hub did not answer, so the fallback took it (`Hub.sendCommand`): its outcome is waited on
        /// there, and its reply is put into the thread here, since the hub's thread may be down with it.
        var fallback = false
        var running = false
        /// It failed and is kept only so Retry can send it again: not waited on, and its words are not
        /// shown as pending (the hub has already put them in the thread, or never had them).
        var failed = false
        /// Instructions for a rewind grab. The grab is uploaded (again, if it failed) before the
        /// command, and a command whose grab cannot be uploaded fails rather than going without it.
        var rewind: Grab?
    }
    private var commands: [Command] = [] {
        didSet {
            waiting = commands.contains { !$0.failed }
            recount()
            StayAwake.shared.refresh()
        }
    }
    private func recount() {
        let live = commands.filter { !$0.failed }
        let words = live.compactMap(\.words) + others.compactMap(\.words)
        if words != pending { pending = words }
        if !pending.isEmpty { landOn = nil }
    }
    private var tasks: [String: Task<Void, Never>] = [:]
    /// The grab the recording now running is instructions for (`startInstructions`).
    private var instructing: Grab?
    private var stream: Task<Void, Never>?
    private var loading = false
    private var reloadAfter = false

    private init() {
        PhoneLink.shared.onToken = { [weak self] in self?.tokenArrived() }
    }

    func requestRecording(_ flow: Capture.Flow = .standard, fast: Bool = false, speak: Bool = false) {
        requestedAt = Date()
        requestedFlow = flow
        requestedFast = fast
        requestedSpeak = speak
        recordRequested = true
    }

    /// A launcher's request is still worth acting on.
    var requestIsFresh: Bool { Date().timeIntervalSince(requestedAt) < Self.requestWindow }

    /// The page is on screen: load now, and follow the conversation and the tool calls of the hub
    /// command running until `deactivate`.
    @discardableResult func activate() -> Task<Void, Never> {
        let loaded = Task { await load() }
        if stream == nil { openStream() }
        return loaded
    }

    private func openStream() {
        stream = Task {
            // Frames that went by while the stream was down are gone, `done` among them, so whatever
            // tool lines are up describe a run that may have ended: drop them with the reload.
            await Hub.listen("/api/voice-stream", reconnected: { [weak self] in await self?.caughtUp() },
                             dropped: { [weak self] in self?.stale() }) { [weak self] event, data in
                await self?.voiceFrame(event, data)
            }
        }
    }

    private func caughtUp() async {
        activity = []
        await load()
    }

    /// Home left the screen or the app went to the background. Also drops the tool lines: the run's
    /// `done` can go by while the stream is closed, and kept, its tool calls sat UNDER the reply the next
    /// activation loaded, as if they had come after it.
    func deactivate() {
        stream?.cancel()
        stream = nil
        activity = []
        others = []
    }

    /// Home left the screen: the older answers laid out above the window go. Only then, because rows
    /// removed and re-added above the screen shift everything on it.
    func dropHeld() { held = [] }

    func load() async {
        #if targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("-threaddemo") { demo(); return }
        #endif
        if loading { reloadAfter = true; return }
        loading = true
        defer { loading = false }
        repeat {
            reloadAfter = false
            do {
                let catchingUp = !current
                let began = Date()
                var how: [String: Any] = [:]
                if catchingUp {
                    let r = try await Hub.catchUpThread()
                    thread = r.rows
                    how = ["via": r.via, "tries": r.tries, "ms": Int(Date().timeIntervalSince(began) * 1000)]
                    if let staleSince { how["stale_ms"] = Int(Date().timeIntervalSince(staleSince) * 1000) }
                } else {
                    thread = try await Hub.thread()
                }
                current = true
                if let s = staleLook {
                    staleLook = nil
                    if thread.last?.id != s.last {
                        Hub.log("error", ["msg": "watch home: a look ended on a stale thread that was missing newer rows; the catch-up brought them \(Int(Date().timeIntervalSince(s.since)))s after it went stale (\(how["via"] ?? "-"), \(how["tries"] ?? 0) tries)"])
                    }
                }
                if let flying = try? await Hub.inFlight() { others = []; flying.forEach(request) }
                dropAnswered()
                hold()
                noteShown()
                if failure == .noToken { failure = nil }
                Hub.log("thread", ["rows": thread.count, "last": String((thread.last?.text ?? "").prefix(80))].merging(how) { a, _ in a })
            } catch HubError.noToken {
                failure = .noToken
            } catch {
                // Keep showing what was there, marked stale; the next frame or activation reloads.
                stale()
            }
        } while reloadAfter
    }

    #if targetEnvironment(simulator)
    private var demoStarted = false
    /// `-threaddemo` at launch: a made-up thread, then one command walked through it the way the hub
    /// delivers a real one (the user's words pending, tool calls, the reply loaded, the pending words dropped),
    /// so where each step lands can be watched in a simulator with no hub token.
    private func demo() {
        guard !demoStarted else { return }
        demoStarted = true
        let long = String(repeating: "This is a long line of reply text that wraps across the watch. ", count: 10)
        thread = (0..<4).flatMap { i in
            [Message(id: "u\(i)", role: "user", text: "Question number \(i) about something", request_id: nil, session_id: nil),
             Message(id: "a\(i)", role: "assistant", text: "Answer \(i). " + long, request_id: nil, session_id: nil,
                     needs_read: i == 1)]
        }
        Task {
            try? await Task.sleep(for: .seconds(4))
            pending = ["What does the next answer look like when it lands"]
            try? await Task.sleep(for: .seconds(2))
            activity = [ActivityLine(text: "get_lists", kind: .tool), ActivityLine(text: "Looking it up.", kind: .thought)]
            try? await Task.sleep(for: .seconds(3))
            activity = []
            thread += [Message(id: "u9", role: "user", text: pending[0], request_id: nil, session_id: nil),
                       Message(id: "a9", role: "assistant", text: "NEW REPLY FIRST LINE. " + long, request_id: nil, session_id: nil)]
            await Task.yield()
            pending = []
        }
    }
    #endif

    func startRecording(flow: Capture.Flow = .standard, fast: Bool = false, speak: Bool = false) {
        // A command paused by an interruption is carried on, never refused: the launcher (a complication,
        // the Action button) asks for a recording the way a press does (WatchUI `control`).
        if capture.owner == .hub && capture.paused { return capture.resumeDraft(how: Capture.trigger) }
        guard capture.free else {
            Hub.fail("record-refused", ["view": "chat", "owner": String(describing: capture.owner)])
            return
        }
        Hub.log("record-start", ["view": "chat", "running": commands.count, "flow": flow.rawValue, "fast": fast, "speak": speak])
        failure = nil
        recordingFast = fast
        recordingSpeak = speak
        // A command ends itself at the silence after the user speaks, or at the next press. A session's follow-up records the same way (Sessions.startRecording).
        capture.start(for: .hub, flow: flow, onSilence: { [weak self] in self?.stopRecording() }) { [weak self] error in
            self?.failure = (error as? Recorder.Failure) == .denied ? .micDenied : .message(error.localizedDescription)
        }
    }

    /// Records the user's instructions for the rewind grab on screen: locked like a session follow-up (red, only
    /// a press ends it), and sent as a command carrying the grab, which the hub hands the orchestrator
    /// together with the user's words (docs/REWIND.md).
    func startInstructions(for grab: Grab?) {
        guard let grab else {
            Hub.fail("record-refused", ["view": "rewind", "why": "no-grab"])
            WKInterfaceDevice.current().play(.failure)
            return
        }
        guard capture.free else {
            Hub.fail("record-refused", ["view": "rewind", "owner": String(describing: capture.owner)])
            return
        }
        Hub.log("record-start", ["view": "rewind", "running": commands.count])
        failure = nil
        recordingFast = false
        recordingSpeak = false
        instructing = grab
        capture.start(for: .hub, flow: .locked) { [weak self] error in
            self?.instructing = nil
            self?.failure = (error as? Recorder.Failure) == .denied ? .micDenied : .message(error.localizedDescription)
        }
    }

    /// Ends the recording and sends it. The wrist is tapped at the moment the microphone closes —
    /// which the silence may have decided, so it is the one moment nothing else reports.
    func stopRecording() {
        guard capture.owner == .hub, var finished = capture.stop() else { return }
        finished.fast = recordingFast
        finished.speak = recordingSpeak
        recordingFast = false
        recordingSpeak = false
        WKInterfaceDevice.current().play(.stop)
        Hub.log("record-stop", ["view": "chat", "seconds": finished.duration, "heard": finished.heard, "peak": finished.peak,
                                   "chirped": finished.chirped.map { $0 as Any } ?? NSNull()])
        var command = Command(clip: finished)
        command.rewind = instructing
        instructing = nil
        commands.append(command)
        if finished.about != nil { askedFromAnswer += 1 }
        run(command.msgId)
    }

    /// Always-on listening, engaged from home: the watch joins the Mac and the ESP as a listener until
    /// it is turned off again.
    func toggleListening() {
        failure = nil
        capture.toggleListening { [weak self] error in
            self?.failure = (error as? Recorder.Failure) == .denied ? .micDenied : .message(error.localizedDescription)
        }
    }

    /// Rewind, engaged or dropped (the Buffer control): the last stretch of audio kept in memory for a grab.
    func toggleRewind() {
        failure = nil
        capture.toggleRewind { [weak self] error in
            self?.failure = (error as? Recorder.Failure) == .denied ? .micDenied : .message(error.localizedDescription)
        }
    }

    /// Ends the recording and throws it away.
    func cancelRecording() {
        if capture.owner == .hub {
            Hub.log("record-cancel", ["view": "chat"])
            capture.cancel()
            instructing = nil
        }
    }

    /// Sends again every command that is not on its way now; with none, reloads the thread.
    func retry() {
        failure = nil
        let idle = commands.filter { !$0.running }
        if idle.isEmpty { Task { await load() } }
        for c in idle {
            update(c.msgId) { $0.failed = false }
            run(c.msgId)
        }
    }

    /// Rows the hub has written, put into the thread in place (an update) or where they belong (a new row).
    /// What a voice frame and an answer bring: nothing here waits on reading the thread again.
    private func take(_ rows: [Message]) {
        var next = thread
        for row in rows {
            if let i = next.firstIndex(where: { $0.id == row.id }) { next[i] = row } else { next.insert(row, at: ThreadOrder.place(row, in: next)) }
        }
        if next.count > Self.threadCap { next.removeFirst(next.count - Self.threadCap) }
        guard next != thread else { return }
        thread = next
        dropAnswered()
        hold()
        noteShown()
    }
    /// **A reply drawn above the words that asked for it is a failure**, reported once per command so the
    /// responder opens an incident: the store has them in order, so it is this view that put them wrong.
    /// Checked on what home draws (`recent`) at the end of `hold()`, which every change to the thread ends in.
    private func checkOrder() {
        let rows = recent
        for bad in ThreadOrder.misordered(rows) where !misordered.contains(bad.id) {
            misordered.insert(bad.id)
            let words = rows[bad.wordsAt].text ?? ""
            Hub.fail("thread-misordered", ["id": bad.id, "why": "a reply is drawn above the command that asked for it",
                                            "reply_at": bad.replyAt, "words_at": bad.wordsAt, "rows": rows.count,
                                            "held": held.count, "words": String(words.prefix(80))])
        }
    }
    private var misordered: Set<String> = []

    /// Another device's command whose row is in the thread has landed.
    private func dropAnswered() {
        let answered = Set(thread.compactMap(\.request_id))
        if others.contains(where: { answered.contains($0.id) }) { others.removeAll { answered.contains($0.id) } }
    }

    /// A hub request before its conversation row exists (status-hub lib/streams.js heardStart).
    private func request(_ r: RequestView) {
        if r.always_on == true { return }
        let over = ["done", "error", "dropped"].contains(r.status ?? "")
        if let cmid = r.cmid, commands.contains(where: { $0.msgId == cmid }) { mine[r.id] = cmid }
        if let msgId = mine[r.id] {
            if over { mine[r.id] = nil; return }
            if let words = r.text, !words.isEmpty { update(msgId) { if $0.words == nil { $0.words = words } } }
            return
        }
        if over { others.removeAll { $0.id == r.id }; return }
        if thread.contains(where: { $0.request_id == r.id }) { return }
        let words = (r.text ?? "").isEmpty ? nil : r.text
        if let i = others.firstIndex(where: { $0.id == r.id }) { others[i].words = words ?? others[i].words }
        else { others.append((r.id, words)) }
    }
    /// The most rows kept: what `Hub.thread` reads, with room for the unread answers it adds.
    private static let threadCap = 60

    /// Counts commands sent with an inbox answer open (`Recorder.Clip.about`). The answer is context for
    /// that one command; home closes the inbox on it, so the command and its reply go in line in the
    /// thread (docs/WATCH.md § The inbox).
    @Published private(set) var askedFromAnswer = 0

    /// Logs `shown` once per request, the moment its reply is in the thread: the last stamp of a
    /// command's timing (status-hub docs/HUB-INTERNALS.md § Command timing).
    private func noteShown() {
        let mine = Set(commands.compactMap(\.requestId))
        for m in thread where m.role == "assistant" {
            guard let rid = m.request_id, mine.contains(rid), !shownReplies.contains(rid) else { continue }
            shownReplies.insert(rid)
            Hub.log("shown", ["id": rid])
        }
    }
    private var shownReplies: Set<String> = []

    private func hold() {
        let tail = Set(thread.suffix(shownCount).map(\.id))
        let asks = Set(unread.compactMap(\.request_id))
        for m in thread.dropLast(shownCount) where !held.contains(where: { $0.id == m.id })
            && (unread.contains(m) || m.request_id.map(asks.contains) == true) {
            held.append(m)
        }
        held.removeAll { tail.contains($0.id) }
        // By their own times, each command's words above its reply: a held row may no longer be in the thread.
        let sorted = ThreadOrder.sorted(held)
        if sorted != held { held = sorted }
        checkOrder()
    }

    /// An answer has been read: on screen with the wrist up long enough, or its notification swiped
    /// away.
    func markRead(_ id: String) {
        guard !readHere.contains(id) else { return }
        readHere.insert(id)
        Hub.log("read", ["id": id])
        sendRead(id)
    }

    private func sendRead(_ id: String) {
        Task {
            let trips = Hub.requestMark()
            do { try await Hub.read(id) } catch {
                let away = Hub.backgrounded(error, since: trips)
                var fields: [String: Any] = ["id": id, "error": String(describing: error).prefix(120).description]
                // Left waiting while the watch put the app away: the transport counted it
                // (`Hub.requestFailed`), and the mark is sent again below or by `resendReads`.
                if away {
                    fields["also"] = "request-failed"
                    fields["background"] = true
                }
                Hub.log("read-failed", fields)
                if owedReads.failed(id, backgrounded: away, inFront: Hub.foreground.withLock({ $0 })) { sendRead(id) }
            }
        }
    }

    /// The app came to the front: the marks that did not go through are sent again.
    func resendReads() {
        for id in owedReads.take() { sendRead(id) }
    }

    /// The inbox's "Mark all read": every unread answer cleared here at once, and on the hub.
    func markAllRead() {
        let ids = unread.map(\.id)
        readHere.formUnion(ids)
        Hub.log("read-all")
        Task {
            let trips = Hub.requestMark()
            do { try await Hub.readAll() } catch {
                Hub.log("read-all-failed", ["error": "\(error)"])
                // Each is owed on its own, as a single read is, and goes when the app is next in front.
                let away = Hub.backgrounded(error, since: trips)
                for id in ids where owedReads.failed(id, backgrounded: away, inFront: Hub.foreground.withLock({ $0 })) { sendRead(id) }
            }
        }
    }

    /// Home lands on this answer instead of the newest row, until the user scrolls or speaks a command.
    func land(on id: String) {
        landOn = id
        landings += 1
    }

    /// The user scrolled: an answer landed on by request has been delivered, and the page is theirs again.
    func releaseLanding() {
        guard let id = landOn else { return }
        landOn = nil
        Hub.log("land-released", ["id": id])
    }

    private func tokenArrived() {
        if failure == .noToken { retry() } else { Task { await load() } }
    }

    private func update(_ msgId: String, _ change: (inout Command) -> Void) {
        guard let i = commands.firstIndex(where: { $0.msgId == msgId }) else { return }
        change(&commands[i])
    }

    private func finish(_ msgId: String) {
        if let c = commands.first(where: { $0.msgId == msgId }), let clip = c.clip {
            try? FileManager.default.removeItem(at: clip.url)
        }
        commands.removeAll { $0.msgId == msgId }
        mine = mine.filter { $0.value != msgId }
        tasks[msgId] = nil
    }

    private func voiceFrame(_ event: String, _ data: String) async {
        guard event == "voice", let frame = try? JSONDecoder().decode(VoiceFrame.self, from: Data(data.utf8)) else { return }
        switch frame.kind {
        case "activity":
            guard (frame.row?.focus ?? "hub") == "hub" else { return }
            switch frame.row?.state {
            case "tool", "text":
                if let text = frame.row?.text, !text.isEmpty {
                    activity.append(ActivityLine(text: text, kind: frame.row?.state == "text" ? .thought : .tool))
                }
            case "working", "done":
                activity = []
            default:
                break
            }
        case "message":
            // The frame carries the row: it goes straight into the thread. Only a row that opens a new
            // context, or one this view cannot place, reads the thread again.
            if let row = (try? JSONDecoder().decode(MessageFrame.self, from: Data(data.utf8)))?.row {
                guard (row.focus ?? "hub") == "hub", (row.mode ?? "hub") == "hub" else { return }
                if row.ctx_break == true { await load() } else { take([row]) }
            } else {
                await load()
            }
        case "request":
            if let r = (try? JSONDecoder().decode(RequestFrame.self, from: Data(data.utf8)))?.row { request(r) }
        case "mode", "reset":
            await load()
        default:
            break
        }
    }

    private func run(_ msgId: String) {
        guard let command = commands.first(where: { $0.msgId == msgId }), !command.running else { return }
        failure = nil
        update(msgId) { $0.running = true }
        tasks[msgId] = Task {
            defer { update(msgId) { $0.running = false } }
            do {
                var requestId = command.requestId
                var fallback = command.fallback
                if requestId == nil {
                    guard let clip = command.clip else { finish(msgId); return }
                    let began = Date()
                    // A grab's instructions go nowhere without the grab: this throws when it cannot be
                    // uploaded, and the command fails into Retry.
                    let rewind = try await command.rewind?.upload()
                    let sent = try await Awake.hold("sending a voice command") {
                        try await Hub.sendCommand(clip, msgId: msgId, rewind: rewind)
                    }
                    let heard = sent.heard
                    fallback = sent.fallback
                    Hub.log("sent", ["ms": Int(Date().timeIntervalSince(began) * 1000), "fallback": fallback,
                                     "rewind": rewind ?? "",
                                     "id": heard.id ?? "", "words": (heard.transcript ?? "").count])
                    guard let id = heard.id else {
                        // The hub heard no words, so there is no command.
                        Hub.log("heard-nothing", ["view": "chat"])
                        finish(msgId)
                        WKInterfaceDevice.current().play(.failure)
                        return
                    }
                    requestId = id
                    mine[id] = msgId
                    if clip.speak { SpokenCommands.shared.remember(id) }
                    update(msgId) { $0.requestId = id; $0.words = heard.transcript; $0.fallback = fallback }
                }
                let outcome = fallback ? try await Hub.fallbackOutcome(requestId!) : try await Hub.outcome(requestId!)
                if Task.isCancelled { return }
                if outcome.status == "error" {
                    Hub.log("command-failed", ["id": requestId ?? "", "error": String((outcome.error ?? "").prefix(120))])
                    failure = .message(outcome.error ?? "")
                    WKInterfaceDevice.current().play(.failure)
                    // The worker ran it and failed, so a retry uploads the clip again as a new attempt.
                    update(msgId) { $0.requestId = nil; $0.running = false; $0.failed = true; $0.msgId = UUID().uuidString }
                    tasks[msgId] = nil
                } else {
                    Hub.log("answered", ["view": "chat", "id": requestId ?? ""])
                    if outcome.dispatched == true, let id = requestId { SpokenCommands.shared.awaitSession(id) }
                    // The reply IS the end of the run, whether or not its `done` frame got here.
                    activity = []
                    // Shown from the answer itself. The thread is read again only when the answer did
                    // not carry its rows, which is the hub before this change.
                    if let rows = outcome.messages, !rows.isEmpty { take(rows) } else if !fallback { await load() }
                    // A fallback reply is shown from its outcome when the thread did not bring it: the
                    // hub that serves the thread is the thing that did not answer.
                    if fallback, let id = requestId, !thread.contains(where: { $0.request_id == id }) {
                        let words = commands.first(where: { $0.msgId == msgId })?.words
                        thread += [Message(id: id + ":user", role: "user", text: words, request_id: id, session_id: nil),
                                   Message(id: id + ":reply", role: "assistant", text: outcome.result, request_id: id, session_id: nil)]
                    }
                    finish(msgId)
                    WKInterfaceDevice.current().play(.notification)
                }
            } catch HubError.noToken {
                update(msgId) { $0.failed = true }
                failure = .noToken
            } catch {
                if Task.isCancelled { return }
                Hub.log("send-failed", ["error": String(describing: error).prefix(120).description])
                update(msgId) { $0.failed = true }
                failure = .message(error.localizedDescription)
                WKInterfaceDevice.current().play(.failure)
            }
        }
    }
}

/// A `message` frame of `/api/voice-stream`: the conversation row itself, as written.
private struct MessageFrame: Decodable {
    let row: Message?
}

/// A `request` frame of `/api/voice-stream`.
private struct RequestFrame: Decodable {
    let row: RequestView?
}

/// A frame of `/api/voice-stream`. `activity` rows are the worker's live reports (a tool call, the
/// command starting, it finishing); `message` rows are the conversation's own rows as they are written.
private struct VoiceFrame: Decodable {
    struct Row: Decodable {
        let text: String?
        let state: String?
        let focus: String?
    }
    let kind: String
    let row: Row?
}
