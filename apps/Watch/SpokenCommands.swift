import Foundation

/// **Spoken commands** (status-hub docs/HUB-INTERNALS.md § Spoken commands): a command recorded from the
/// Hub Speak complication has its replies read aloud on this watch (`Speaker`), in the hub's voice. Those
/// are the orchestrator's own answer (the row's `request_id`) and, when the command started a session, that
/// session's answer relayed back into the thread later (`reply_to`). Nothing else is spoken.
///
/// The watch remembers which commands it sent that way, in `UserDefaults`, because a session's answer can
/// land many minutes later, after the app has been suspended or relaunched: a reply that arrived while the
/// app was away is read when the thread next loads (`Chat.load`), not lost.
///
/// **It stays awake for the session's answer.** When the hub says a spoken command started a session
/// (`Hub.Outcome.dispatched`), the watch holds the microphone (`StayAwake`) and keeps the thread's stream
/// open wrist-down (`RootView.follow`) until that answer arrives, up to `sessionWait`, so it is read the
/// moment it lands rather than at the next raise.
@MainActor
final class SpokenCommands {
    static let shared = SpokenCommands()

    private let defaults = UserDefaults.standard
    private static let reqsKey = "spoken-commands"       // [requestId: sentAt seconds]
    private static let saidKey = "spoken-replies-said"   // message ids already read aloud, newest last
    /// How long a spoken command's replies are still worth reading out. A dispatched session can run a
    /// long while; past this a reply arriving is read in the thread like any other.
    private static let keep: TimeInterval = 3 * 60 * 60

    private var queue: [Message] = []

    /// Commands whose session's answer has not come yet, with when the watch started waiting.
    private(set) var awaitingSession: [String: Date] = [:]
    /// The longest it stays awake for one session's answer. A spoken command is meant to be quick, so a
    /// session past this is one to read later, at the next raise, rather than hold the battery for.
    static let sessionWait: TimeInterval = 15 * 60
    /// Re-runs the app's stream and stay-awake decisions when waiting starts or stops (`RootView.follow`).
    var changed: (() -> Void)?
    var isAwaitingSession: Bool { !awaitingSession.isEmpty }

    /// The hub said this spoken command started a session: wait awake for its answer.
    func awaitSession(_ requestId: String) {
        guard live()[requestId] != nil, awaitingSession[requestId] == nil,
              !Chat.shared.thread.contains(where: { $0.reply_to == requestId }) else { return }   // already in
        awaitingSession[requestId] = Date()
        Hub.log("speak-await-session", ["request": requestId])
        changed?()
        StayAwake.shared.refresh()
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.sessionWait))
            guard let self, self.awaitingSession[requestId] != nil else { return }
            Hub.log("speak-await-session-ended", ["request": requestId, "how": "timeout"])
            self.stopAwaiting(requestId)
        }
    }

    private func stopAwaiting(_ requestId: String) {
        guard awaitingSession.removeValue(forKey: requestId) != nil else { return }
        changed?()
        StayAwake.shared.refresh()
    }

    private init() {
        Speaker.shared.onFinished = { [weak self] in self?.next() }
    }

    /// A command this watch sent from the Hub Speak complication, by its voice_requests id.
    func remember(_ requestId: String) {
        var reqs = live()
        reqs[requestId] = Date().timeIntervalSince1970
        defaults.set(reqs, forKey: Self.reqsKey)
    }

    /// The thread as it now stands: reads aloud, once each, the replies to commands this watch sent spoken.
    func consider(_ thread: [Message]) {
        let reqs = live()
        guard !reqs.isEmpty else { return }
        var said = defaults.stringArray(forKey: Self.saidKey) ?? []
        var added = false
        for m in thread where m.role == "assistant" && !(m.text ?? "").isEmpty {
            guard let owner = m.request_id ?? m.reply_to, reqs[owner] != nil,
                  !said.contains(m.id), !queue.contains(where: { $0.id == m.id }) else { continue }
            said.append(m.id)
            queue.append(m)
            added = true
        }
        // The session's answer is in: nothing more to stay awake for.
        for m in thread { if let r = m.reply_to, awaitingSession[r] != nil {
            Hub.log("speak-await-session-ended", ["request": r, "how": "answered"])
            stopAwaiting(r)
        } }
        guard added else { next(); return }
        defaults.set(Array(said.suffix(50)), forKey: Self.saidKey)
        next()
    }

    /// The next queued reply, once nothing else is playing and nothing is recording: the user's own voice
    /// wins, and a reply held back for it is read when the thread next changes or the speaking ends.
    private func next() {
        guard !queue.isEmpty, !Speaker.shared.isSpeaking, Capture.shared.owner == nil else { return }
        let m = queue.removeFirst()
        Hub.log("speak-auto", ["id": m.id, "request": m.request_id ?? m.reply_to ?? "", "session": m.session_id ?? ""])
        Speaker.shared.speak(m.text ?? "")
        if !Speaker.shared.isSpeaking { next() }   // nothing in it to say once the markdown is gone
    }

    /// Forgets the replies waiting their turn: playback was stopped (`StopPlayback`). They stay in the thread.
    func dropQueued() { queue = [] }

    private func live() -> [String: Double] {
        let all = defaults.dictionary(forKey: Self.reqsKey) as? [String: Double] ?? [:]
        let now = Date().timeIntervalSince1970
        let kept = all.filter { now - $0.value < Self.keep }
        if kept.count != all.count { defaults.set(kept, forKey: Self.reqsKey) }
        return kept
    }
}
