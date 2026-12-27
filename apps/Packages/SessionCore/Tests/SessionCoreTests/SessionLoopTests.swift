import Foundation
import Testing
@testable import SessionCore

// The session loop against a scripted counter. Samples are commands: a positive
// number sets the count and starts a set, 0 closes the set at its current count, and
// `hold` makes that pass wait inside the counter until the test releases it, which
// is how a Stop or a Discard is made to land in the middle of a pass.

let hold = -1

struct Record: CountedRecord {
    let count: Int
    let manual: Bool
    static func manual(reps: Int) -> Record { Record(count: reps, manual: true) }
}

/// Lets a test hold a counting pass open. Thread-safe: the counter runs on the
/// box's actor, the test on the main actor.
final class Gate: @unchecked Sendable {
    private let entered = DispatchSemaphore(value: 0)
    private let released = DispatchSemaphore(value: 0)

    func block() {
        entered.signal()
        released.wait()
    }

    /// Wait, without holding the main actor, until a pass is blocked in the counter.
    func waitEntered() async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            DispatchQueue.global().async {
                self.entered.wait()
                c.resume()
            }
        }
    }

    func release() { released.signal() }
}

struct ScriptedCounter: SetCounter {
    let gate: Gate
    var count = 0
    var isCounting = false
    private var held: [Int] = []

    init(gate: Gate) { self.gate = gate }

    mutating func ingest(_ samples: [Int]) -> [CounterEvent<Record, Int>] {
        var events: [CounterEvent<Record, Int>] = []
        for s in samples {
            if s == hold { gate.block(); continue }
            held.append(s)
            if s > 0 {
                events.append(isCounting ? .reps(s) : .committed(s))
                count = s
                isCounting = true
            } else if s == 0, isCounting {
                events.append(count >= 6 ? .closed(Record(count: count, manual: false), held)
                                         : .tooShort(Record(count: count, manual: false), held))
                count = 0
                isCounting = false
                held = []
            }
        }
        return events
    }

    mutating func finish() -> CounterEvent<Record, Int>? {
        guard isCounting, count > 0 else { return nil }
        defer { count = 0; isCounting = false; held = [] }
        let rec = Record(count: count, manual: false)
        return count >= 6 ? .closed(rec, held) : .tooShort(rec, held)
    }

    mutating func discard() -> [Int] {
        guard isCounting else { return [] }
        defer { count = 0; isCounting = false; held = [] }
        return held
    }
}

/// Stands in for the watch: what was pulled, reported, uploaded and corrected.
@MainActor
final class World {
    var queue: [[Int]] = []
    var reports: [Record] = []
    var uploads: [(count: Int?, cancelled: Bool)] = []
    var keys: [UUID] = []
    var corrections: [(key: UUID, reps: Int)] = []
    var removals: [UUID] = []
    /// Answers to "what is armed", held for the test to give when `holdChecks` is set.
    var holdChecks = false
    var checks: [@Sendable (Armed?, Bool) -> Void] = []
    let gate = Gate()

    func feed(_ samples: [Int]) { queue.append(samples) }

    func session() -> SessionLoop<ScriptedCounter> {
        let gate = gate
        let effects = SessionEffects<Record, Int>(
            locked: {}, rep: { _ in }, setEnded: {}, release: {},
            upload: { [unowned self] _, verdict, _, cancelled in
                uploads.append((verdict?.count, cancelled))
            },
            report: { [unowned self] rec, key in
                reports.append(rec)
                keys.append(key)
            },
            correct: { [unowned self] key, reps in corrections.append((key, reps)) },
            remove: { [unowned self] key in removals.append(key) },
            checkArmed: { [unowned self] done in
                if holdChecks { checks.append(done) } else { done(nil, true) }
            })
        let loop = SessionLoop(effects: effects, makeCounter: { ScriptedCounter(gate: gate) },
                               floor: .milliseconds(5))
        return loop
    }

    func pull() -> [Int] { queue.isEmpty ? [] : queue.removeFirst() }
}

/// Wait until `condition` holds; fails the test after `seconds`.
@MainActor
func until(_ seconds: Double = 5, _ condition: () -> Bool,
           sourceLocation: SourceLocation = #_sourceLocation) async {
    let deadline = Date().addingTimeInterval(seconds)
    while !condition() {
        if Date() > deadline {
            Issue.record("timed out", sourceLocation: sourceLocation)
            return
        }
        try? await Task.sleep(for: .milliseconds(2))
    }
}

@MainActor
@Suite struct SessionLoopTests {

    @Test func setIsFoundCountedClosedAndLoggedOnce() async {
        let w = World()
        let s = w.session()
        s.begin(pull: w.pull)
        #expect(s.phase == .armed)

        w.feed([3, 5])
        await until { s.phase == .counting && s.count == 5 }

        w.feed([8, 0])
        await until { s.phase == .armed && s.sets.count == 1 }
        #expect(w.reports.map(\.count) == [8])
        #expect(w.uploads.count == 1 && w.uploads[0].count == 8 && !w.uploads[0].cancelled)

        // A detection the counter rejects is uploaded as cancelled and never logged.
        w.feed([2, 4, 0])
        await until { w.uploads.count == 2 }
        #expect(w.uploads[1].cancelled)
        #expect(s.sets.count == 1)

        // Wrist edits act on the report the set was logged as.
        s.adjust(0, by: 1)
        s.remove(0)
        #expect(w.corrections.map(\.reps) == [9])
        #expect(w.corrections.map(\.key) == w.keys && w.removals == w.keys)
        #expect(s.lastReps == nil)

        await s.stop()?.value
        #expect(s.phase == .off)
        #expect(w.reports.count == 1)
    }

    @Test func manualSetIsLoggedThroughTheSamePath() async {
        let w = World()
        let s = w.session()
        s.begin(pull: w.pull)
        s.addManual(reps: 12)
        s.addManual(reps: 0)
        #expect(w.reports.map(\.count) == [12])
        #expect(w.reports[0].manual)
        #expect(s.lastReps == 12)
        await s.stop()?.value
        // Manual sets carry no recording.
        #expect(w.uploads.isEmpty)
    }

    /// Stop pressed while a pass that closes the set is still running. The set is
    /// logged exactly once, and the session stays off.
    @Test func stopDuringAPassThatClosesTheSetLogsItOnce() async {
        let w = World()
        let s = w.session()
        s.begin(pull: w.pull)
        w.feed([7])
        await until { s.count == 7 }

        w.feed([9, 0, hold])
        await w.gate.waitEntered()
        let stop = s.stop()
        await until { !s.isRunning }
        w.gate.release()
        await stop?.value

        #expect(w.reports.map(\.count) == [9])
        #expect(s.sets.count == 1)
        #expect(s.phase == .off)
        #expect(s.count == 0)
    }

    /// Stop pressed while a pass is running inside an open set. Stop closes what that
    /// pass left, and the finished pass cannot bring the set back.
    @Test func stopDuringAPassClosesWhatThePassLeft() async {
        let w = World()
        let s = w.session()
        s.begin(pull: w.pull)
        w.feed([7])
        await until { s.count == 7 }

        w.feed([9, hold])
        await w.gate.waitEntered()
        let stop = s.stop()
        await until { !s.isRunning }
        w.gate.release()
        await stop?.value

        #expect(w.reports.map(\.count) == [9])
        #expect(s.phase == .off)
    }

    /// Discard pressed while a pass is running. The finished pass cannot bring the
    /// discarded set back, so it is never logged.
    @Test func discardDuringAPassIsNotUndone() async {
        let w = World()
        let s = w.session()
        s.begin(pull: w.pull)
        w.feed([7])
        await until { s.count == 7 }

        w.feed([9, hold])
        await w.gate.waitEntered()
        let discard = s.discardCurrent()
        // Let Discard reach the counter's queue behind the held pass.
        try? await Task.sleep(for: .milliseconds(20))
        w.gate.release()
        await discard?.value
        await until { s.phase == .armed }

        // Give the loop a few more passes; nothing may revive the set.
        try? await Task.sleep(for: .milliseconds(50))
        #expect(s.phase == .armed)
        #expect(s.count == 0)
        await s.stop()?.value
        #expect(w.reports.isEmpty)
        #expect(w.uploads.count == 1 && w.uploads[0].count == nil && w.uploads[0].cancelled)
    }

    /// Stop answers on screen at the press, whatever the counter is doing, and a second
    /// press while it is still closing does nothing.
    @Test func stopShowsAtOnceWhileThePassIsStillRunning() async {
        let w = World()
        let s = w.session()
        s.begin(pull: w.pull)
        w.feed([7])
        await until { s.count == 7 }
        w.feed([8, hold])
        await w.gate.waitEntered()

        let pressed = ContinuousClock.now
        let closing = s.stop()
        #expect(s.phase == .off && s.count == 0)
        #expect(ContinuousClock.now - pressed < .milliseconds(100))
        #expect(s.stop() == nil)

        w.gate.release()
        await closing?.value
        #expect(w.reports.map(\.count) == [8])
    }

    /// Start, Stop, Start, pressed quickly: each shows, the last one wins, and the set
    /// open at the Stop is still logged once.
    @Test func startAfterStopWinsOverTheSessionStillClosing() async {
        let w = World()
        let s = w.session()
        s.begin(pull: w.pull)
        w.feed([7])
        await until { s.count == 7 }
        w.feed([8, hold])
        await w.gate.waitEntered()
        let closing = s.stop()
        #expect(s.phase == .off)
        s.begin(pull: w.pull)
        #expect(s.phase == .armed)

        w.gate.release()
        await closing?.value
        #expect(s.phase == .armed)
        #expect(w.reports.map(\.count) == [8])
        w.feed([6, 0])
        await until { w.reports.count == 2 }
        await s.stop()?.value
        #expect(s.phase == .off)
    }

    /// Discard answers at the press too, and pressing it again is not a second discard.
    /// The running pass closing that very set does not log it.
    @Test func discardShowsAtOnceAndTheSetThePassClosesIsNotLogged() async {
        let w = World()
        let s = w.session()
        s.begin(pull: w.pull)
        w.feed([7])
        await until { s.count == 7 }
        w.feed([9, hold, 0])
        await w.gate.waitEntered()

        let pressed = ContinuousClock.now
        let discard = s.discardCurrent()
        #expect(s.phase == .armed && s.count == 0)
        #expect(ContinuousClock.now - pressed < .milliseconds(100))
        #expect(s.discardCurrent() == nil)

        w.gate.release()
        await discard?.value
        #expect(w.reports.isEmpty && s.sets.isEmpty)
        #expect(w.uploads.count == 1 && w.uploads[0].cancelled)

        // The next set counts as usual.
        w.feed([6, 0])
        await until { w.reports.count == 1 }
        await s.stop()?.value
    }

    /// The edit buttons show at once with nothing answering, press after press, and
    /// every press is passed on under the key the set was reported with.
    @Test func editsShowAtOnceAndNeedNoAnswer() {
        let w = World()
        w.holdChecks = true
        let s = w.session()
        s.addManual(reps: 10)
        for _ in 0..<3 { s.adjust(0, by: 1) }
        s.adjust(0, by: -1)
        #expect(s.sets[0].reps == 12)
        #expect(w.corrections.map(\.reps) == [11, 12, 13, 12])
        for _ in 0..<20 { s.adjust(0, by: -1) }
        #expect(s.sets[0].reps == 1)
        s.remove(0)
        s.remove(0)
        s.adjust(0, by: 1)
        #expect(s.sets[0].removed && w.removals == w.keys)
    }

    /// An older answer about what is armed never replaces a newer one, and one that
    /// could not be had leaves the last one showing.
    @Test func theNewestArmedAnswerWins() async {
        let w = World()
        w.holdChecks = true
        let s = w.session()
        s.refreshArmed()
        s.refreshArmed()
        let bench = Armed(label: "Bench · 100 lb", exercise: "Bench", weight: 100)
        w.checks[1](bench, true)
        await until { s.armedAs == bench.label }
        w.checks[0](nil, true)
        try? await Task.sleep(for: .milliseconds(20))
        #expect(s.armedAs == bench.label)

        s.refreshArmed()
        w.checks[2](nil, false)
        await until { s.watcherUnreachable }
        #expect(s.armedAs == bench.label)
    }
}
