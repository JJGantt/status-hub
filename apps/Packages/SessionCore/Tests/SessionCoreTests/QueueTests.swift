import Foundation
import Testing
@testable import SessionCore

// The two queues against a server that answers however the test says, or never.

func scratch() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("sessioncore-\(UUID().uuidString)")
}

func names(_ dir: URL) -> [String] {
    ((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []).sorted()
}

/// The `workset` function as the watch sees it: stores a report once per (time, reps), amends by id.
actor Server {
    struct Row { var id: Int; var reps: Int; var at: String; var corrected: Int?; var deleted = false }
    enum Mode { case up, down, losesAnswers, refuses(Int), hangs }
    var mode = Mode.up
    var rows: [Row] = []
    var requests: [String] = []
    /// An older function, which reads nothing but the report itself.
    var ignoresEditsInReports = false
    private var inFlight = 0
    private(set) var mostInFlight = 0

    func set(_ m: Mode) { mode = m }
    func ignoreEdits() { ignoresEditsInReports = true }

    func answer(_ r: ReportQueue.Request) async -> SendAnswer {
        inFlight += 1
        mostInFlight = max(mostInFlight, inFlight)
        defer { inFlight -= 1 }
        requests.append(r.method)
        await Task.yield()
        switch mode {
        case .down: return .unreachable("offline")
        case .refuses(let code): return .http(code, Data())
        case .hangs: try? await Task.sleep(for: .seconds(3600)); return .unreachable("hung")
        case .up, .losesAnswers: break
        }
        let body = try! JSONSerialization.jsonObject(with: r.body) as! [String: Any]
        var out = Data()
        if r.method == "POST" {
            let at = body["occurred_at"] as! String, reps = body["reps"] as! Int
            var row = rows.first { $0.at == at && $0.reps == reps }
            if row == nil {
                row = Row(id: 100 + rows.count, reps: reps, at: at)
                if !ignoresEditsInReports {
                    row!.corrected = body["corrected_reps"] as? Int
                    row!.deleted = body["deleted"] as? Bool ?? false
                }
                rows.append(row!)
            }
            out = try! JSONSerialization.data(withJSONObject: [["id": row!.id, "deleted": row!.deleted,
                                                                "corrected_reps": row!.corrected as Any? ?? NSNull()]])
        } else {
            let i = rows.firstIndex { r.route == "report?id=\($0.id)" }!
            if let c = body["corrected_reps"] as? Int { rows[i].corrected = c }
            if let d = body["deleted"] as? Bool { rows[i].deleted = d }
        }
        if case .losesAnswers = mode { return .unreachable("answer lost") }
        return .done(out)
    }
}

final class Lines: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [(event: String, line: QueueLine)] = []
    func add(_ e: String, _ l: QueueLine) { lock.withLock { all.append((e, l)) } }
    func count(_ e: String, _ l: QueueLine) -> Int { lock.withLock { all.filter { $0.event == e && $0.line == l }.count } }
    var errors: Int { lock.withLock { all.filter { $0.line == .error }.count } }
}

@MainActor
@Suite struct ReportQueueTests {
    let dir = scratch()
    let server = Server()
    let lines = Lines()

    func queue(retry: Duration = .seconds(3600), directory: URL?? = nil) -> ReportQueue {
        ReportQueue(directory: directory ?? dir, log: { [lines] e, _, l in lines.add(e, l) },
                    retryDelay: { _ in retry }, send: { [server] in await server.answer($0) })
    }

    func waitRows(_ want: Int) async { await untilAsync { await server.rows.count == want } }

    func untilAsync(_ condition: () async -> Bool, sourceLocation: SourceLocation = #_sourceLocation) async {
        for _ in 0..<2500 {
            if await condition() { return }
            try? await Task.sleep(for: .milliseconds(2))
        }
        Issue.record("timed out", sourceLocation: sourceLocation)
    }

    @Test func aSetIsSentOnceAndLeavesTheDisk() async {
        let q = queue()
        q.report(UUID(), reps: 8, at: Date(), session: "watch", algorithm: "a")
        await until { !q.entries[0].owed }
        q.flush()
        #expect(await server.requests == ["POST"])
        #expect(await server.rows.map(\.reps) == [8])
        #expect(names(dir).isEmpty)
        #expect(lines.errors == 0)
    }

    @Test func setsMadeOfflineSurviveTheAppBeingKilledAndArriveInOrder() async {
        await server.set(.down)
        let first = queue()
        let t = Date()
        for i in 0..<3 {
            first.report(UUID(), reps: 6 + i, at: t.addingTimeInterval(Double(i)), session: "watch", algorithm: "a")
        }
        await until { lines.count("set-report-retry", .note) > 0 }
        #expect(names(dir).count == 3)

        await server.set(.up)
        let relaunched = queue()
        relaunched.flush()
        await waitRows(3)
        await until { names(dir).isEmpty }
        #expect(await server.rows.map(\.reps) == [6, 7, 8])
        #expect(await server.mostInFlight == 1)
        // The one that had been tried says it was late; none of it is an error.
        #expect(lines.count("set-report-late", .warn) == 1)
        #expect(lines.errors == 0)
    }

    @Test func aLostAnswerDoesNotStoreTheSetTwice() async {
        await server.set(.losesAnswers)
        let q = queue(retry: .milliseconds(5))
        q.report(UUID(), reps: 8, at: Date(), session: "watch", algorithm: "a")
        await waitRows(1)
        await server.set(.up)
        await until { !q.entries[0].owed }
        #expect(await server.rows.count == 1)
        #expect(names(dir).isEmpty)
    }

    /// Edited before the set was ever sent: it arrives already corrected.
    @Test func editsMadeOfflineArriveWithTheSet() async {
        await server.set(.down)
        let q = queue(retry: .milliseconds(5))
        let a = UUID(), b = UUID(), t = Date()
        q.report(a, reps: 8, at: t, session: "watch", algorithm: "a")
        q.report(b, reps: 9, at: t.addingTimeInterval(1), session: "watch", algorithm: "a")
        q.correct(a, reps: 10)
        q.correct(a, reps: 11)
        q.remove(b)
        await server.set(.up)
        await until { q.entries.allSatisfy { !$0.owed } }
        #expect(await server.rows.map(\.corrected) == [11, nil])
        #expect(await server.rows.map(\.deleted) == [false, true])
        #expect(await !server.requests.contains("PATCH"))
    }

    /// A function that stores only the report still ends up with the edit, sent after it.
    @Test func anEditTheReportDidNotCarryIsSentAfterIt() async {
        await server.ignoreEdits()
        await server.set(.down)
        let q = queue(retry: .milliseconds(5))
        let a = UUID()
        q.report(a, reps: 8, at: Date(), session: "watch", algorithm: "a")
        q.correct(a, reps: 10)
        await server.set(.up)
        await until { !q.entries[0].owed }
        #expect(await server.rows[0].corrected == 10)
        #expect(await server.requests.last == "PATCH")
    }

    /// Ten quick presses end where they ended, in far fewer requests, and one made with no
    /// connection survives a relaunch.
    @Test func editsAfterTheReportEndWhereTheyEnded() async {
        let q = queue()
        let a = UUID()
        q.report(a, reps: 8, at: Date(), session: "watch", algorithm: "a")
        await until { !q.entries[0].owed }
        for n in 9...18 { q.correct(a, reps: n) }
        await until { !q.entries[0].owed }
        #expect(await server.rows[0].corrected == 18)
        #expect(await server.requests.count <= 4)

        await server.set(.down)
        q.remove(a)
        await until { lines.count("set-remove-retry", .note) == 1 }
        #expect(names(dir).count == 1)
        await server.set(.up)
        queue().flush()
        await untilAsync { await server.rows[0].deleted }
    }

    /// A set the server will never take is reported, set aside, and does not hold up the next.
    @Test func aSetRefusedForGoodIsSetAsideAndReported() async {
        await server.set(.refuses(400))
        let q = queue()
        q.report(UUID(), reps: 8, at: Date(), session: "watch", algorithm: "a")
        await until { q.entries.isEmpty }
        #expect(lines.count("set-report-failed", .error) == 1)
        #expect(names(dir).count == 1 && names(dir)[0].hasSuffix(".json.bad"))
        await server.set(.up)
        q.report(UUID(), reps: 9, at: Date(), session: "watch", algorithm: "a")
        await waitRows(1)
    }

    /// A refusal that may pass (signed out, restarting) keeps the set, and is reported at the 1st, 2nd,
    /// 4th, 8th … rather than at every attempt.
    @Test func aPassingRefusalKeepsTheSet() async {
        await server.set(.refuses(503))
        let q = queue(retry: .milliseconds(1))
        q.report(UUID(), reps: 8, at: Date(), session: "watch", algorithm: "a")
        await until { q.entries[0].misses >= 9 }
        #expect(lines.count("set-report-failed", .error) == 4)
        await server.set(.up)
        await waitRows(1)
    }

    /// Reporting and editing never wait for the server.
    @Test func nothingWaitsOnAServerThatNeverAnswers() async {
        await server.set(.hangs)
        let q = queue()
        let a = UUID(), pressed = ContinuousClock.now
        q.report(a, reps: 8, at: Date(), session: "watch", algorithm: "a")
        for n in 9...12 { q.correct(a, reps: n) }
        q.remove(a)
        #expect(ContinuousClock.now - pressed < .milliseconds(100))
        #expect(q.entries[0].corrected == 12 && q.entries[0].deleted)
        #expect(names(dir).count == 1)
    }

    @Test func aFileThatCannotBeReadIsReportedAndKept() throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data("not a set".utf8).write(to: dir.appendingPathComponent("x.json"))
        #expect(queue().entries.isEmpty)
        #expect(lines.count("set-queue-unreadable", .error) == 1)
        #expect(names(dir) == ["x.json.bad"])
    }

    @Test func aSetThatCannotBeStoredIsReportedAndStillSent() async {
        let q = queue(directory: .some(nil))
        q.report(UUID(), reps: 8, at: Date(), session: "watch", algorithm: "a")
        #expect(lines.count("set-queue-failed", .error) == 1)
        await waitRows(1)
    }
}

/// Answers for recordings: what was sent, and one mode for every request.
actor Bucket {
    var answer = SendAnswer.done(Data())
    var sent: [String] = []
    private var inFlight = 0
    private(set) var mostInFlight = 0
    func set(_ a: SendAnswer) { answer = a }
    func take(_ name: String) async -> SendAnswer {
        inFlight += 1
        mostInFlight = max(mostInFlight, inFlight)
        sent.append(name)
        try? await Task.sleep(for: .milliseconds(5))
        inFlight -= 1
        return answer
    }
}

@Suite struct UploadQueueTests {
    let dir = scratch()
    let bucket = Bucket()
    let lines = Lines()
    let t = Date(timeIntervalSince1970: 1_000)

    func queue(retryDelay: @escaping @Sendable (Int) -> Duration = { _ in .milliseconds(20) }) -> UploadQueue {
        UploadQueue(directory: dir, log: { [lines] e, _, l in lines.add(e, l) }, retryDelay: retryDelay,
                    send: { [bucket] name, _ in await bucket.take(name) })
    }

    @Test func aRecordingLeavesOnlyOnceStored() async {
        await bucket.set(.unreachable("offline"))
        let q = queue()
        await q.add(at: t) { Data($0.utf8) }
        #expect(names(dir) == ["unlabeled_0_1000.csv"])
        #expect(lines.errors == 0)
        await bucket.set(.done(Data()))
        await queue().flush()
        #expect(names(dir).isEmpty)
    }

    /// Two sets closed in one second are two recordings, and a flush asked for while another is sending
    /// does not send a file twice.
    @Test func nothingIsOverwrittenOrSentTwice() async {
        let q = queue()
        await withTaskGroup(of: Void.self) { g in
            for _ in 0..<3 { g.addTask { await q.add(at: t) { Data($0.utf8) } } }
            for _ in 0..<5 { g.addTask { await q.flush() } }
        }
        await q.flush()
        #expect(await bucket.sent.sorted() == ["unlabeled_0_1000", "unlabeled_0_1001", "unlabeled_0_1002"])
        #expect(await bucket.mostInFlight == 1)
        #expect(names(dir).isEmpty)
    }

    /// One that will never be taken is reported once, kept on the watch, and not sent again.
    @Test func aRecordingRefusedForGoodIsSetAside() async {
        await bucket.set(.http(413, Data()))
        let q = queue()
        await q.add(at: t) { Data($0.utf8) }
        await q.flush()
        #expect(await bucket.sent.count == 1)
        #expect(lines.count("capture-upload-failed", .error) == 1)
        #expect(names(dir) == ["unlabeled_0_1000.csv.refused"])
    }

    func until(_ done: () async -> Bool) async {
        for _ in 0..<500 where !(await done()) { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(await done())
    }

    /// Nobody asks again: the queue comes back to it by itself.
    @Test func aPassingRefusalIsReportedOnceAndTriedAgain() async {
        await bucket.set(.http(503, Data()))
        let q = queue()
        await q.add(at: t) { Data($0.utf8) }
        await until { await bucket.sent.count >= 3 }
        #expect(lines.count("capture-upload-failed", .error) == 1)
        await bucket.set(.done(Data()))
        await until { names(dir).isEmpty }
    }

    /// Several waiting and a server refusing everything: one request, however often a flush is asked for.
    @Test func aRefusalEndsTheRoundAndFlushesWaitItOut() async {
        await bucket.set(.unreachable("offline"))
        let q = queue(retryDelay: { _ in .seconds(3600) })
        for _ in 0..<3 { await q.add(at: t) { Data($0.utf8) } }
        let before = await bucket.sent.count
        await bucket.set(.http(401, Data()))
        for _ in 0..<5 { await q.flush() }
        #expect(await bucket.sent.count == before + 1)
        #expect(names(dir).count == 3)
    }

    /// Each refused round waits longer than the last, and a stored recording starts the count again.
    @Test func theWaitGrowsUntilSomethingIsStored() async {
        final class Rounds: @unchecked Sendable {
            private let lock = NSLock()
            private var seen: [Int] = []
            func add(_ n: Int) { lock.withLock { seen.append(n) } }
            var all: [Int] { lock.withLock { seen } }
        }
        let rounds = Rounds()
        await bucket.set(.http(503, Data()))
        let q = queue(retryDelay: { rounds.add($0); return .milliseconds(20) })
        await q.add(at: t) { Data($0.utf8) }
        await until { rounds.all.count >= 3 }
        #expect(Array(rounds.all.prefix(3)) == [1, 2, 3])
        await bucket.set(.done(Data()))
        await until { names(dir).isEmpty }
        let n = rounds.all.count
        await bucket.set(.http(503, Data()))
        await q.add(at: t) { Data($0.utf8) }
        await until { rounds.all.count > n }
        #expect(rounds.all[n] == 1)
    }

    /// One recording the server never manages to take does not keep the others on the watch.
    @Test func aRecordingAlwaysRefusedDoesNotHoldTheOthersBack() async {
        let q = UploadQueue(directory: dir, log: { _, _, _ in }, retryDelay: { _ in .milliseconds(20) },
                            send: { name, _ in name.hasSuffix("1000") ? .http(500, Data()) : .done(Data()) })
        for _ in 0..<3 { await q.add(at: t) { Data($0.utf8) } }
        await until { names(dir) == ["unlabeled_0_1000.csv"] }
    }

    @Test func anAlreadyStoredRecordingCountsAsStored() {
        #expect(SendAnswer.http(409, Data(), ok: [409]) == .done(Data()))
        #expect(SendAnswer.http(409, Data()) == .refused("HTTP 409", final: true))
        #expect(SendAnswer.http(401, Data()) == .refused("HTTP 401", final: false))
    }
}

@MainActor
@Suite struct SharedHoldTests {
    /// The hold is given back when the last holder lets go, once, however often each asks.
    @Test func theLastHolderGivesItBack() async {
        final class Holder {}
        var given = 0
        let hold = SharedHold(take: { nil }, giveBack: { given += 1 })
        let session = Holder(), recording = Holder()
        #expect(await hold.acquire(session) == nil)
        _ = await hold.acquire(session)
        _ = await hold.acquire(recording)
        hold.release(recording)
        hold.release(recording)
        #expect(given == 0)
        hold.release(session)
        #expect(given == 1)
        hold.release(session)
        #expect(given == 1)
    }

    /// Coming to the front takes a lost hold again while someone still needs it, and never otherwise.
    @Test func aLostHoldIsTakenAgainOnlyWhileHeld() async {
        final class Holder {}
        var taken = 0
        let hold = SharedHold(take: { taken += 1; return nil }, giveBack: {})
        await hold.retake()
        #expect(taken == 0)
        let session = Holder()
        _ = await hold.acquire(session)
        await hold.retake()
        #expect(taken == 2)
        hold.release(session)
        await hold.retake()
        #expect(taken == 2)
    }
}
