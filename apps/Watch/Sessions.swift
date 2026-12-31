import Foundation
import WatchKit

/// A row of `/api/sessions`. The hub sends running sessions and parked ones as two lists, each most
/// recently active first; running then parked is the order every surface draws, and `n` is the number
/// "session three" means.
struct SessionRow: Decodable, Identifiable, Equatable {
    let id: String
    let label: String?
    let custom_title: String?
    let repo: String?
    let status: String?
    let working: Bool?
    let claude_session_id: String?
    /// The start of what it last said (its prompt until it has replied), whitespace collapsed and cut
    /// to 120 characters by the hub.
    let say: String?
    /// A finished reply nobody has opened. The hub decides it (`reply_at` against `seen_at`) so every
    /// surface agrees; tool calls and thoughts do not set it, so it marks an answer and nothing else.
    let unread: Bool?
    /// An ops-responder incident run, drawn as an alert. The hub decides it from the label the
    /// responder gives every session it dispatches.
    let incident: Bool?
    /// An incident that is his: he answered it, or it needs his decision. `sum` is what broke, and `say`
    /// is then what its agent last said, as on any other row.
    let mine: Bool?
    let sum: String?
    /// A session running on Codex rather than Claude, drawn blue the way an incident is drawn red. The
    /// hub decides it (`agent`), and never sets both.
    let codex: Bool?
    /// The colour of the machine holding it (gray Mac, green Pi, violet Fly), drawn as a thin bar on the
    /// row's right edge. The hub decides it so every surface paints the same one.
    let machine_color: String?
    /// Pinned by the user: pins are a set, held at the top of the list, most recently pinned first.
    let pinned: Bool?
    /// The number the user says out loud, which is also the row's position: pinned sessions first (most
    /// recently pinned on top), then most recently active, running and parked together.
    let n: Int?
    /// When it last did something — its last prompt or reply, the instant the list is ordered by.
    let at: String?
    /// The permission dialog it is stopped on (routes/prompts.js): the call it wants to make, and the id
    /// Approve / Deny answer. On the row until the dialog is answered anywhere.
    let prompt: Ask?
    struct Ask: Decodable, Equatable {
        let id: String
        /// The call itself: the tool and its command, path or URL.
        let line: String
        /// What the session says the call is for (the description on a Bash or Agent call), when it gave one.
        let desc: String?
    }
    /// A screen it handed over and is waiting on (routes/handoffs.js): its newest screenshot and what it
    /// needs. On the row until he presses Done or Cancel.
    let handoff: Handoff?
    struct Handoff: Decodable, Equatable { let id: String; let note: String?; let target: String; let img: String?; let seq: Int }
    /// What it still has running in the background once its turn is over: each background agent by its
    /// description, and whether a background shell is running. Nil when nothing is.
    let background: Background?
    struct Background: Decodable, Equatable {
        let agents: [String]
        /// Each background shell by the description its Bash call gave it.
        let shells: [String]?
        /// A background shell is running, named in `shells` or not.
        let shell: Bool
    }
    /// Work it started still going on with no turn in flight, drawn as work in progress.
    var inBackground: Bool { working != true && background != nil }

    var name: String { sessionName(custom_title, label, repo) ?? id }
    var running: Bool { status == "resident" }
    var ago: String? { agoLabel(at) }
    /// The conversation this row is a stretch of. A resume makes a new row for the same conversation
    /// (`claude --resume` keeps its id), so everything the page keeps about a session is keyed by this.
    var key: String { claude_session_id ?? id }
}

/// An ISO instant as the phone's sessions list writes its age: now / 12m / 3h / 2d. Used by the sessions
/// list and the inbox. Postgres drops the fraction when it is zero, so both forms parse.
func agoLabel(_ at: String?) -> String? {
    guard let at else { return nil }
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var t = iso.date(from: at)
    if t == nil { iso.formatOptions = [.withInternetDateTime]; t = iso.date(from: at) }
    guard let t else { return nil }
    let s = Date().timeIntervalSince(t)
    if s < 90 { return "now" }
    if s < 3600 { return "\(Int((s / 60).rounded()))m" }
    if s < 86400 { return "\(Int((s / 3600).rounded()))h" }
    return "\(Int((s / 86400).rounded()))d"
}

/// **One event of a conversation's list**, as the hub keeps it (routes/conversation.js, the event log): the user's words
/// (`prompt`), a tool call, what the session says between tool calls (`text`), or its reply. `seq` is
/// its position in the conversation, given by the hub; `id` its identity. A prompt queued behind a
/// running turn and later read by the model is one event at two moments, same id, the second marked
/// `seen`; a prompt this watch sent carries the message's own id as `cmd`.
struct SessionEvent: Decodable, Equatable {
    let seq: Int
    let id: String
    let kind: String
    let text: String
    let seen: Bool?
    let cmd: String?
    let at: String?
}

/// An agent a session started (status-hub routes/agents.js): a row of its conversation, opened as a page of what
/// it said and did.
struct SessionAgent: Decodable, Equatable, Identifiable {
    struct Line: Decodable, Equatable { let kind: String; let text: String }
    let id: String
    /// The call that started it: the id of that event in its parent's list.
    let call: String?
    /// The agent that started it; nil when the session itself did.
    let parent: String?
    let label: String
    let state: String
    let started: String?
    let ended: String?
    let last: Line?
    let seq: Int?
    var running: Bool { state == "running" }

    /// How long it has run, or ran.
    func span(_ now: Date) -> String {
        guard let from = Self.time(started), let to = running ? now : Self.time(ended) else { return "" }
        let m = max(1, Int((to.timeIntervalSince(from) / 60).rounded()))
        return m < 60 ? "\(m) min" : "\(m / 60) h" + (m % 60 > 0 ? " \(m % 60) min" : "")
    }
    private static func time(_ s: String?) -> Date? {
        guard let s else { return nil }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }
}

/// What the sessions page's stack holds for an open agent, over its session's key.
enum AgentPath {
    static let prefix = "agent:"
    static func of(_ id: String) -> String { prefix + id }
    static func id(_ path: String) -> String? { path.hasPrefix(prefix) ? String(path.dropFirst(prefix.count)) : nil }
}

/// A conversation's list, and the hub epoch it was numbered in: a hub that restarts numbers from one
/// again, and a list from before it is stale the moment a frame says so.
struct ConversationLog: Equatable {
    var epoch: String?
    var events: [SessionEvent] = []
    var last: Int { events.last?.seq ?? 0 }
}

/// The user's words sent from this watch that the hub does not have yet: shown the instant they are
/// transcribed, and replaced by the event that carries the same id back (`cmd`). `after` is how far the
/// conversation's list had got when it was drawn (see `settlePlaceholders`).
struct Placeholder: Equatable {
    let msgId: String
    let text: String
    let after: Int
}

/// The name a session goes by everywhere: the one the user gave it, else the router's label, else its repo.
private func sessionName(_ names: String?...) -> String? {
    names.compactMap { $0 }.first { !$0.isEmpty }
}

/// The sessions page's state: the list, and per conversation ONE THING — the hub's list of events —
/// plus what this watch itself is doing to it (words being sent, a wait for their reply).
///
/// **The whole rule for the list is in `frame`**: the next seq is appended, a gap is fetched from the
/// hub, an old seq is ignored. Nothing here reconstructs what happened from text or timing; the phone
/// keeps the same list by the same rule (`cards/repos.js`).
@MainActor
final class Sessions: ObservableObject {
    /// One per app, so a tapped notification can open a session (WatchAppDelegate).
    static let shared = Sessions()

    enum Failure: Equatable {
        case micDenied
        case message(String)
    }

    /// The sessions page's navigation: empty is the list, one key is that conversation open. It is the
    /// sessions PAGE's, not the app's: an open session stays open while the user swipes to another page and
    /// back.
    @Published var path: [String] = []
    /// The conversation open, with or without one of its agents open over it.
    var openKey: String? { path.last { AgentPath.id($0) == nil } }
    /// The agents of each conversation opened here, by its key.
    @Published private(set) var agents: [String: [SessionAgent]] = [:]
    private var agentFrames = 0
    /// The sessions page is the one on screen (`RootView.follow`).
    @Published var onPage = false

    /// **Where a command goes**: the session a recording belongs to while it runs, wherever the user has
    /// swiped since, so the press that ends it ends it; otherwise the session open on the sessions page
    /// while that page is showing. Nil is the hub. A session left open on the sessions page does not
    /// take the commands made on home.
    var target: String? {
        if case .session(let key)? = capture.owner { return key }
        return onPage ? openKey : nil
    }

    private init() {}

    /// A session's reply notification, opened: shows that conversation on the sessions page. The row
    /// named may be one the list has not loaded yet — a resumed session's new row.
    func open(rowId: String) async {
        // The list is read first only when it does not know the row yet; a known row opens at once.
        if !rows.contains(where: { $0.id == rowId }) { await load() }
        let key = rows.first { $0.id == rowId }?.key ?? rowId
        path = [key]
        markSeen(key)
        // Fetched here, not left to the view: when this conversation is already the one on screen the
        // view does not appear again, and an app that was in the background missed the stream.
        await loadLog(key)
    }

    /// One row per conversation: its running row if it has one, else its newest parked one.
    @Published private(set) var list: [SessionRow] = []
    /// Each OPENED conversation's list. A conversation nobody has opened is not fetched: its frames
    /// only keep `latest` for the list's row.
    @Published private(set) var logs: [String: ConversationLog] = [:]
    /// The newest event of every conversation the stream has mentioned, for the list's live line.
    @Published private(set) var latest: [String: SessionEvent] = [:]
    /// The user's words on their way from this watch, per conversation.
    @Published private(set) var placeholders: [String: [Placeholder]] = [:]
    /// Conversations with a clip being transcribed or words being handed over right now.
    @Published private(set) var busy: Set<String> = []
    /// **Commands can overlap, and still arrive in the order they were spoken.** Each recording is its
    /// own `Outgoing`, uploaded and transcribed on its own, so one still transcribing blocks no new
    /// recording. Kept until its words are in the session, which is what a retry resends.
    private struct Outgoing { let msgId: String; var clip: Recorder.Clip?; var words: String?; var delivering = false }
    private var outgoing: [String: [Outgoing]] = [:]
    /// The last hand-over per conversation, true once its words are in (or there were none to send). Each
    /// send waits on the one before it before handing its words to the hub, because transcriptions finish
    /// in any order: a long clip and a short one held through a dropped connection come back together, and
    /// racing them put "wait, don't do that yet" into a session ahead of the request it was cancelling.
    /// A hand-over that failed holds everything after it; the retry resends all of them, in order.
    private var delivery: [String: Task<Bool, Never>] = [:]
    private var inFlight: [String: Int] = [:] {
        didSet { busy = Set(inFlight.filter { $0.value > 0 }.keys) }
    }
    /// Follow-ups this watch sent, by conversation, whose reply has not come — their message ids. The
    /// edge sweeps while any is here. Answered when a reply lands after every one of them has been
    /// read (`settle`): a reply to an EARLIER command, or one that came before the words went in, is
    /// not the answer the user is waiting on.
    @Published private(set) var awaiting: [String: Set<String>] = [:]
    /// When each awaited follow-up was handed over, so one the list no longer reaches can be let go.
    private var sentAt: [String: Date] = [:]
    /// A follow-up shows in the list within seconds of being typed (as `queued`, then `said`). One still
    /// absent after this long is older than the list: the hub keeps a conversation's last SESSION_TURNS
    /// turns, so after a hub restart a message from fifteen turns ago is simply not in it — and waiting
    /// for it would sweep the edge until the app was killed.
    private static let notInList: TimeInterval = 120
    @Published private(set) var failures: [String: Failure] = [:]

    /// **Speak mode** (docs/WATCH.md § Speak mode): every reply to the open session, or to one this watch
    /// is waiting on, is read aloud the moment it lands, and follow-ups sent from here ask the session to
    /// answer for the ear. While it is on the app holds the microphone (`StayAwake`) and keeps the session
    /// stream open on every page, so it works wrist-down. Held only in memory: an app relaunched later in
    /// the day does not come back holding the microphone.
    @Published private(set) var speakMode = false
    /// The newest reply already spoken (or already there when the mode came on), per conversation.
    private var spokenSeq: [String: Int] = [:]
    /// Re-runs the app's stream and stay-awake decisions when the mode changes (`RootView.follow`).
    var speakModeChanged: (() -> Void)?
    /// **A finger is on a session's speaker glyph**, from touch-down to lift. The whole page row carries
    /// the one 0.6s hold (it starts a locked recording), and it fires for a hold anywhere, the glyph
    /// included; with this set it toggles speak mode instead. One gesture owns the hold, so two
    /// recognisers firing at the same instant cannot both act.
    var speakerPressed = false

    func toggleSpeakMode() {
        speakMode.toggle()
        if speakMode {
            // Only what lands from now on: the replies already there have been seen.
            for (key, log) in logs { if let r = log.events.last(where: { $0.kind == "reply" }) { spokenSeq[key] = r.seq } }
            for (key, e) in latest where e.kind == "reply" { spokenSeq[key] = max(spokenSeq[key] ?? 0, e.seq) }
        }
        WKInterfaceDevice.current().play(speakMode ? .start : .stop)
        Hub.log("speak-mode", ["on": speakMode])
        speakModeChanged?()
        StayAwake.shared.refresh()
    }

    /// Reads a newly landed reply aloud, once, when the mode is on and the reply belongs to the session
    /// open here or to one this watch sent a follow-up to. A recording in progress wins: the user is talking.
    private func speakIfNew(_ key: String, _ reply: SessionEvent) {
        guard speakMode, reply.kind == "reply", reply.seq > (spokenSeq[key] ?? 0) else { return }
        guard key == openKey || awaiting[key] != nil else { return }
        spokenSeq[key] = reply.seq
        if capture.owner != nil { Hub.log("speak-skipped", ["why": "recording"]); return }
        Hub.log("speak-auto", ["row": row(for: key)?.id ?? key, "seq": reply.seq])
        Speaker.shared.speak(reply.text)
    }

    private let capture = Capture.shared
    /// Every row the hub sent, so a conversation's words go to the row running it.
    private var rows: [SessionRow] = []
    private var stream: Task<Void, Never>?
    /// The in-flight `load()`, if one is running: a second caller awaits THIS rather than returning at
    /// once, so `await load()` keeps its promise that `rows`/`list` are current once it returns.
    private var loadTask: Task<Void, Never>?
    private var reloadAfter = false

    /// The page is on screen: load now, and follow every conversation's events until `deactivate`.
    @discardableResult func activate() -> Task<Void, Never> {
        // The conversation on screen too, and any the watch is waiting on: whatever went by while the
        // app was away is in the hub's list, not here.
        let loaded = Task {
            await load()
            for key in Set(path.suffix(1) + Array(awaiting.keys)) { await loadLog(key) }
            // Swiping back to a session left open is reading whatever landed in it meanwhile.
            if let key = openKey, row(for: key)?.unread == true { markSeen(key) }
        }
        if stream == nil {
            stream = Task {
                await Hub.listen("/api/session-stream", reconnected: { [weak self] in await self?.reloadAll() }) { [weak self] event, data in
                    await self?.frame(event, data)
                }
            }
        }
        return loaded
    }

    func deactivate() {
        stream?.cancel()
        stream = nil
    }

    func load() async {
        if let t = loadTask {
            // Ask it to go around again rather than trust the pass already under way, which may have
            // read before whatever prompted this call, then wait on the SAME task everyone else is.
            reloadAfter = true
            return await t.value
        }
        let t = Task { await self.fetchSessions() }
        loadTask = t
        await t.value
        loadTask = nil
    }

    /// The hub's session payload: `/api/sessions`, or a `sessions` frame on the stream, which carries
    /// the same thing whenever a session starts or ends.
    private struct Lists: Decodable {
        let resident: [SessionRow]
        let evicted: [SessionRow]
        /// When the hub wrote a pushed frame, in ms since 1970 (frames only, not `/api/sessions`).
        var sent: Double? = nil
    }

    private func fetchSessions() async {
        repeat {
            reloadAfter = false
            if let l: Lists = try? await Hub.json("/api/sessions?brief=1") { apply(l) }
        } while reloadAfter
    }

    private func apply(_ l: Lists) {
        let fresh = l.resident + l.evicted
        var seen = Set<String>()
        list = fresh.filter { seen.insert($0.key).inserted }
            .sorted { ($0.n ?? .max) < ($1.n ?? .max) }
        // The hub lists only the newest parked sessions, so one left open on the wrist overnight can fall
        // out of the list while still on screen. Its row is kept for as long as it is open or awaited:
        // without it, record and follow-up have nowhere to send, and the hub resumes it by row id.
        let held = Set(path.suffix(1) + Array(awaiting.keys)).subtracting(seen)
        rows = fresh + rows.filter { held.contains($0.key) }
    }

    /// The row a conversation's words go to: its running row, else its newest parked one.
    func row(for key: String) -> SessionRow? {
        rows.first { $0.key == key && $0.running } ?? rows.first { $0.key == key }
    }

    /// Opening a session is reading it: the mark clears on every surface, not just this one, because
    /// the phone and the wall are looking at the same list. Sent whatever the watch's own copy of the
    /// row says (that copy can predate the reply), and the list reloaded after, since the hub announces
    /// the change to the walls' stream and not to this one.
    func markSeen(_ key: String) {
        guard let r = row(for: key) else { return }
        Task {
            let trips = Hub.requestMark()
            do {
                try await Hub.seen(r.id)
                await load()
            } catch {
                var fields: [String: Any] = ["row": r.id, "error": error]
                // Left waiting while the watch put the app away: the transport counted it
                // (`Hub.requestFailed`), and `load` on return sends the mark again for the open session.
                if Hub.backgrounded(error, since: trips) {
                    fields["also"] = "request-failed"
                    fields["background"] = true
                }
                Hub.log("seen-failed", fields)
            }
        }
    }

    /// Hide a conversation from the list, as the phone's × does. Every row of it is hidden (a running row
    /// and its older parked ones share the key, and the list shows one per key), and it leaves this list at
    /// once rather than on the reload.
    func hide(_ key: String) {
        let ids = rows.filter { $0.key == key }.map(\.id)
        list.removeAll { $0.key == key }
        Task {
            do {
                for id in ids { try await Hub.hideSession(id) }
            } catch {
                Hub.log("hide-failed", ["key": key, "error": error])
            }
            await load()
        }
    }

    /// The conversation's list from the hub — the whole of it, or with `since` only what comes after
    /// that seq, which is what a gap in the stream asks for. Merged by seq (`take`), so a fetch and a
    /// frame that arrived while it was in flight cannot disagree, whichever lands first.
    func loadLog(_ key: String, since: Int? = nil) async {
        guard let r = row(for: key) else { return }
        struct Page: Decodable { let epoch: String?; let events: [SessionEvent]?; let agents: [SessionAgent]? }
        let heard = agentFrames
        let path = since.map { "/api/sessions/\(Hub.pathComponent(r.id))/events?since=\($0)" }
            ?? "/api/sessions/\(Hub.pathComponent(r.id))"
        guard let p: Page = try? await Hub.json(path) else { return }
        take(key, p.events ?? [], epoch: p.epoch)
        // A frame that came while this was being fetched is the newer of the two.
        if let list = p.agents { agents[key] = heard == agentFrames ? list : (agents[key] ?? []).reduce(into: list) { Self.put($1, into: &$0) } }
        Hub.log("log", ["row": r.id, "since": since ?? 0, "got": p.events?.count ?? 0, "last": logs[key]?.last ?? 0])
    }

    private func reloadAll() async {
        await load()
        for key in logs.keys { await loadLog(key) }
    }

    /// Events into a conversation's list, by seq. An epoch that is not the one held is a hub that
    /// restarted and numbered from one again: what was held is dropped first. An event carrying a
    /// message id this watch sent replaces that message's placeholder.
    private func take(_ key: String, _ events: [SessionEvent], epoch: String?) {
        var log = logs[key] ?? ConversationLog()
        // A log already held means these are new or missed events (a live frame, a gap, a reconnect);
        // a first load is history, which speak mode never reads out.
        let held = log.events.last?.seq
        if let epoch, let mine = log.epoch, epoch != mine { log.events = [] }
        if let epoch { log.epoch = epoch }
        var by = [Int: SessionEvent]()
        for e in log.events { by[e.seq] = e }
        for e in events { by[e.seq] = e }
        log.events = by.values.sorted { $0.seq < $1.seq }
        logs[key] = log
        if let last = log.events.last { latest[key] = last }
        settlePlaceholders(key)
        settleOutgoing(key, log.events)
        // Before `settle`, which lets go of the wait that makes this a reply worth speaking.
        if let held, let reply = log.events.last(where: { $0.kind == "reply" }), reply.seq > held {
            speakIfNew(key, reply)
        }
        settle(key)
    }

    /// A failed send whose words are in the list after all (the hub delivered them and its answer was lost
    /// on the way here) is not failed: nothing is left to retry.
    private func settleOutgoing(_ key: String, _ events: [SessionEvent]) {
        guard failures[key] != nil, let mine = outgoing[key], !mine.isEmpty else { return }
        let cmds = Set(events.compactMap { $0.kind == "prompt" ? $0.cmd : nil })
        let left = mine.filter { !cmds.contains($0.msgId) }
        guard left.count < mine.count else { return }
        outgoing[key] = left
        if left.isEmpty { failures[key] = nil; delivery[key] = nil }
    }

    /// A placeholder ends when the list holds its words, judged against EVERYTHING held, never only the
    /// events that just arrived, so the order the event and the send's answer come in cannot leave one
    /// up. A prompt that comes back with no `cmd` at all (the host could not stamp it) after the
    /// placeholder was drawn is taken as the oldest placeholder's words; otherwise that placeholder has
    /// no way to end and sits under the whole turn. Neither rule compares text.
    private func settlePlaceholders(_ key: String) {
        guard var left = placeholders[key], !left.isEmpty else { return }
        let events = logs[key]?.events ?? []
        let cmds = Set(events.compactMap { $0.kind == "prompt" ? $0.cmd : nil })
        left.removeAll { cmds.contains($0.msgId) }
        var orphans = Set<String>()
        for e in events where e.kind == "prompt" && e.cmd == nil && !orphans.contains(e.id) {
            guard let i = left.firstIndex(where: { e.seq > $0.after }) else { continue }
            orphans.insert(e.id)
            left.remove(at: i)
        }
        if left != placeholders[key] { placeholders[key] = left }
        // A reply after the words were sent, with their placeholder still up ten seconds later, means the event
        // for them never arrived by either rule: the doubled prompt on screen. Reported once, as an error, so
        // the responder hears of it rather than the user. The wait lets the event for words typed just as the
        // previous turn ended arrive behind that turn's reply.
        // Words not sent yet are not that (`AwaitRule.stuck`); `drop` looks again once they are.
        let replies = events.compactMap { $0.kind == "reply" ? $0.seq : nil }
        let unsent = Set((outgoing[key] ?? []).map(\.msgId))
        for p in left where !stuckChecked.contains(p.msgId)
            && AwaitRule.stuck(p.msgId, after: p.after, replies: replies, unsent: unsent) {
            stuckChecked.insert(p.msgId)
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(10))
                guard let self, self.placeholders[key]?.contains(where: { $0.msgId == p.msgId }) == true else { return }
                Hub.log("error", ["msg": "watch session page: a sent prompt's placeholder is still up after a reply (session \(self.row(for: key)?.id ?? key), msg \(p.msgId))"])
            }
        }
    }
    private var stuckChecked = Set<String>()

    /// The wait ends when a reply lands after every follow-up the user is waiting on has been read.
    private func settle(_ key: String) {
        guard var waiting = awaiting[key], !waiting.isEmpty, let events = logs[key]?.events else { return }
        let gone = AwaitRule.gone(waiting: waiting, seqs: events.map(\.seq), cmds: Set(events.compactMap(\.cmd)),
                                  sentAt: sentAt, now: Date(), after: Self.notInList)
        if !gone.isEmpty {
            waiting.subtract(gone)
            gone.forEach { sentAt[$0] = nil }
            awaiting[key] = waiting.isEmpty ? nil : waiting
            Hub.fail("await-dropped", ["row": row(for: key)?.id ?? key, "count": gone.count])
            if waiting.isEmpty { return }
        }
        guard let reply = events.last(where: { $0.kind == "reply" }) else { return }
        let answered = waiting.allSatisfy { id in
            events.contains { $0.kind == "prompt" && $0.cmd == id && $0.seen != false && $0.seq < reply.seq }
        }
        guard answered else { return }
        waiting.forEach { sentAt[$0] = nil }
        awaiting[key] = nil
        Hub.log("answered", ["row": row(for: key)?.id ?? key])
        // The wrist is told when a follow-up the WATCH sent is answered. Only these: a session answering
        // something typed on the Mac is not something the user asked the watch about.
        WKInterfaceDevice.current().play(.notification)
    }

    func startRecording(_ key: String) {
        // This session's follow-up paused by an interruption is carried on, never refused (as Chat.startRecording).
        if capture.owner == .session(key) && capture.paused { return capture.resumeDraft(how: Capture.trigger) }
        guard capture.free, row(for: key) != nil else {
            // Each of these used to return in silence, which from the wrist is a record tap doing nothing.
            Hub.fail("record-refused", ["view": "session", "owner": String(describing: capture.owner),
                                       "row": row(for: key)?.id ?? "none"])
            return
        }
        failures[key] = nil
        Hub.log("record-start", ["view": "session", "row": row(for: key)?.id ?? ""])
        // Locked open: a follow-up is sent by the user's next press, never by a pause.
        capture.start(for: .session(key), flow: .locked, onSilence: { [weak self] in self?.stopRecording(key) }) { [weak self] error in
            Hub.log("record-failed", ["error": error])
            self?.failures[key] = (error as? Recorder.Failure) == .denied ? .micDenied : .message(error.localizedDescription)
        }
    }

    /// Ends the recording and sends it into the session, alongside anything still on its way.
    func stopRecording(_ key: String) {
        guard capture.owner == .session(key), let clip = capture.stop() else { return }
        // The wrist is told the moment the microphone closes, as on home: the silence may have decided
        // it, and nothing else says so.
        WKInterfaceDevice.current().play(.stop)
        Hub.log("record-stop", ["view": "session", "seconds": clip.duration, "heard": clip.heard, "peak": clip.peak,
                                   "chirped": clip.chirped.map { $0 as Any } ?? NSNull()])
        let item = Outgoing(msgId: UUID().uuidString, clip: clip, words: nil)
        outgoing[key, default: []].append(item)
        send(key, item.msgId)
    }

    /// Ends the recording and throws it away.
    func cancelRecording(_ key: String) {
        if capture.owner == .session(key) {
            Hub.log("record-cancel", ["view": "session"])
            capture.cancel()
        }
    }

    /// Sends again whatever has not reached the session.
    func retry(_ key: String) {
        failures[key] = nil
        delivery[key] = nil
        for item in outgoing[key] ?? [] { send(key, item.msgId) }
    }

    /// The hub transcribes the clip without enqueueing anything (`?dry=1`), then hands the words to the
    /// session: typed in if it is running, resumed with them if it is parked — the hub decides. Once the
    /// words are known, a retry only resends them. The msgId makes a resend unable to type them twice,
    /// and it is what the event for these words carries back (`cmd`), so the placeholder shown the
    /// moment they are transcribed is replaced by id.
    private func send(_ key: String, _ msgId: String) {
        guard var item = outgoing[key]?.first(where: { $0.msgId == msgId }) else { return }
        inFlight[key, default: 0] += 1
        let before = delivery[key]
        // The hub hands the words over itself, unless earlier ones are still on their way from here: those
        // go in first, which only this side can order.
        let alone = outgoing[key]?.first?.msgId == msgId
        delivery[key] = Task { @MainActor in
            defer { inFlight[key, default: 1] -= 1 }
            var trips = Hub.requestMark()
            do {
                if item.words == nil {
                    guard let clip = item.clip else { return true }
                    Hub.log("upload", ["view": "session", "seconds": clip.duration])
                    let heard = try await Hub.sendAudio(clip, msgId: msgId, dry: true,
                                                        session: alone ? row(for: key)?.id ?? key : nil, spoken: speakMode)
                    try? FileManager.default.removeItem(at: clip.url)
                    guard let text = heard.transcript, !text.isEmpty else {
                        Hub.log("heard-nothing", ["view": "session"])
                        drop(key, msgId)
                        WKInterfaceDevice.current().play(.failure)
                        return true
                    }
                    item.words = text
                    item.clip = nil
                    item.delivering = heard.delivering == true
                    update(key, item)
                    Hub.log("heard", ["view": "session", "words": text.count])
                    // The user's words on screen the instant they are transcribed, before the hub has them.
                    placeholders[key, default: []].append(Placeholder(msgId: msgId, text: text, after: logs[key]?.last ?? 0))
                    settlePlaceholders(key)
                }
                // In the order spoken: the words before these go in first, or these wait for the retry.
                if let before, await before.value == false {
                    Hub.log("followup-held", ["row": row(for: key)?.id ?? key, "words": item.words?.count ?? 0])
                    return false
                }
                let words = item.words ?? ""
                let rowId = row(for: key)?.id ?? key
                trips = Hub.requestMark()
                let ignored = try await Hub.followUp(rowId, text: words, msgId: msgId, spoken: speakMode)
                Hub.log("followup-sent", ["row": rowId, "words": item.words?.count ?? 0, "ignored": ignored])
                drop(key, msgId)
                // The hub taking nothing (a thank-you-shaped transcription) sends nothing to the
                // session: no event will come for it, and nothing is waited on.
                if ignored {
                    placeholders[key] = placeholders[key]?.filter { $0.msgId != msgId }
                    return true
                }
                awaiting[key, default: []].insert(msgId)
                sentAt[msgId] = Date()
                return true
            } catch {
                // The hub already has these words and is delivering them; this request only waited to hear
                // so, and the wrist dropped under it. A delivery that fails is the hub's to report, and one
                // that never shows in the session is `await-dropped`.
                if item.delivering, Hub.backgrounded(error, since: trips) {
                    Hub.log("followup-by-hub", ["row": row(for: key)?.id ?? key, "msg": msgId])
                    drop(key, msgId)
                    awaiting[key, default: []].insert(msgId)
                    sentAt[msgId] = Date()
                    settle(key)
                    return true
                }
                Hub.log("send-failed", ["view": "session", "error": error])
                failures[key] = .message(error.localizedDescription)
                WKInterfaceDevice.current().play(.failure)
                return false
            }
        }
    }

    private func update(_ key: String, _ item: Outgoing) {
        guard let i = outgoing[key]?.firstIndex(where: { $0.msgId == item.msgId }) else { return }
        outgoing[key]?[i] = item
    }

    private func drop(_ key: String, _ msgId: String) {
        outgoing[key]?.removeAll { $0.msgId == msgId }
        settlePlaceholders(key)
    }

    private static func put(_ a: SessionAgent, into list: inout [SessionAgent]) {
        if let i = list.firstIndex(where: { $0.id == a.id }) { list[i] = a } else { list.append(a) }
    }

    /// The agents drawn in a conversation, or in one agent's own page: an agent belongs to the agent that
    /// started it, or to the conversation once that one is over and it is not (cards/agents.js has the same rule).
    func agents(in key: String, under parent: String?) -> [SessionAgent] {
        let list = agents[key] ?? []
        return list.filter { a in
            let p = a.parent.flatMap { id in list.first { $0.id == id } }
            return (p.map { $0.running || !a.running } ?? false ? p?.id : nil) == parent
        }
    }

    /// The agent an open agent page is showing.
    func agent(_ id: String) -> SessionAgent? {
        for list in agents.values { if let a = list.first(where: { $0.id == id }) { return a } }
        return nil
    }

    /// One `ev` frame: an event of some conversation, with its seq. **The whole rule**: the next seq is
    /// appended; a gap means the hub has what went by, and it is fetched from the last seq held; an
    /// old seq is a duplicate delivery and is ignored. A conversation not opened here only keeps its
    /// newest event, for the list's row.
    private func frame(_ event: String, _ data: String) async {
        if event == "sessions" {
            let l: Lists
            do { l = try JSONDecoder().decode(Lists.self, from: Data(data.utf8)) }
            catch { Hub.fail("sessions-frame-undecodable", ["error": error]); return }
            apply(l)
            // How late the list reached the wrist: a session started while this page is open should
            // appear within seconds, and a frame held up on the way (the phone's relay) is the failure.
            if let sent = l.sent {
                let lag = Int(Date().timeIntervalSince1970 * 1000 - sent)
                if lag > 10_000 { Hub.fail("sessions-frame-late", ["lag_ms": lag]) }
            }
            return
        }
        if event == "agent" {
            struct Step: Decodable { let conversation: String; let agent: SessionAgent }
            let s: Step
            do { s = try JSONDecoder().decode(Step.self, from: Data(data.utf8)) }
            catch { Hub.fail("agent-frame-undecodable", ["error": error]); return }
            // A session not opened here reads its agents when it is.
            guard logs[s.conversation] != nil else { return }
            agentFrames += 1
            Self.put(s.agent, into: &agents[s.conversation, default: []])
            return
        }
        struct Frame: Decodable { let conversation: String; let session: String?; let epoch: String?; let ev: SessionEvent }
        guard event == "ev", let f = try? JSONDecoder().decode(Frame.self, from: Data(data.utf8)) else { return }
        let key = f.conversation
        latest[key] = f.ev
        // Every frame for the conversation on screen, so the hub's log shows whether the stream reaches
        // the wrist live or arrives late in a lump.
        if key == openKey {
            Hub.log("frame", ["row": f.session ?? "", "seq": f.ev.seq, "kind": f.ev.kind, "text": String(f.ev.text.prefix(50))])
        }
        guard let log = logs[key] else {
            // Not opened here, so `take` never sees it; a reply to it can still be one to speak.
            speakIfNew(key, f.ev)
            return
        }
        if let epoch = f.epoch, let mine = log.epoch, epoch != mine { await loadLog(key); return }
        let seq = f.ev.seq
        if seq <= log.last { return }
        if seq > log.last + 1 { Task { await loadLog(key, since: log.last) } }
        take(key, [f.ev], epoch: f.epoch)
        if f.ev.kind == "reply" {
            // The list's `say` and `unread` follow the row, which the host writes on its own path.
            await load()
            // A reply landing on the session the user is looking at is read as it lands.
            if onPage && openKey == key { markSeen(key) }
        }
    }
}
