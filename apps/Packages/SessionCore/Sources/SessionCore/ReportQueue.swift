import Foundation

/// Every set the watch has to tell the server about, and every correction to one, until the server has it.
///
/// A set is written to disk before it is sent and leaves only once the server has answered with its row,
/// so it survives a gym with no connection, the app being killed and an answer that never arrives. The
/// server answers a report it already has with the stored row, which is what makes sending one again safe.
///
/// **One entry per set, holding what the set should be** (its count as corrected, or removed) beside what
/// the server is known to have. An edit changes the entry whether or not the set has been sent yet, and
/// whatever still differs is sent next, so an edit made before the report has landed is not lost and ten
/// quick presses send only where they ended up.
///
/// Sent one at a time, oldest first: the server keeps the rep watcher armed by each set's time, so sets
/// have to arrive in the order they happened.
@MainActor
public final class ReportQueue {

    public struct Request: Sendable, Equatable {
        public let route: String
        public let method: String
        public let body: Data
    }

    struct Entry: Codable, Equatable {
        let key: UUID
        let reps: Int
        let occurredAt: String
        let session: String
        let algorithm: String
        let queued: Date
        /// What the wrist has made of it since.
        var corrected: Int?
        var deleted = false
        /// The server's row, once it has one, and the edits that row carries.
        var reportID: Int?
        var storedCorrected: Int?
        var storedDeleted = false
        /// Attempts in a row that did not get through.
        var misses = 0

        var owed: Bool { reportID == nil || corrected != storedCorrected || deleted != storedDeleted }
    }

    private let directory: URL?
    private let send: @Sendable (Request) async -> SendAnswer
    private let log: QueueLog
    private let retryDelay: @Sendable (Int) -> Duration

    /// Unsent sets, and the ones sent recently enough to be edited, oldest first.
    private(set) var entries: [Entry] = []
    private var draining = false
    private var retry: Task<Void, Never>?
    /// Rounds in a row that ended with something still owed.
    private var failedRounds = 0

    /// The server takes an edit for two hours after the set, so a sent entry older than that is done with.
    private static let editable: TimeInterval = 2 * 60 * 60

    /// `directory` nil means nothing can be stored: sets are then held in memory only, and each is reported.
    public init(directory: URL?,
                log: @escaping QueueLog,
                retryDelay: @escaping @Sendable (Int) -> Duration = { .seconds(min(300, 5 * (1 << min($0 - 1, 6)))) },
                send: @escaping @Sendable (Request) async -> SendAnswer) {
        self.directory = directory
        self.log = log
        self.retryDelay = retryDelay
        self.send = send
        load()
    }

    // MARK: - what the session tells it

    /// A finished set. `key` is how it is named by every later edit.
    public func report(_ key: UUID, reps: Int, at: Date, session: String, algorithm: String) {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        entries.removeAll { !$0.owed && Date().timeIntervalSince($0.queued) > Self.editable }
        let e = Entry(key: key, reps: reps, occurredAt: iso.string(from: at), session: session,
                      algorithm: algorithm, queued: Date())
        entries.append(e)
        store(e)
        flush()
    }

    public func correct(_ key: UUID, reps: Int) {
        guard reps > 0 else { return }
        edit(key) { $0.corrected = reps }
    }

    public func remove(_ key: UUID) { edit(key) { $0.deleted = true } }

    private func edit(_ key: UUID, _ change: (inout Entry) -> Void) {
        guard let i = entries.firstIndex(where: { $0.key == key }) else {
            return log("set-edit-failed", ["error": "the set is no longer held"], .error)
        }
        change(&entries[i])
        store(entries[i])
        flush()
    }

    /// Send whatever is owed now: after each set and edit, and whenever the app comes to the front.
    public func flush() {
        guard !draining, entries.contains(where: \.owed) else { return }
        retry?.cancel()
        retry = nil
        draining = true
        Task { await drain() }
    }

    // MARK: - sending

    private func drain() async {
        // Refused this round, so the round moves on to the next set instead of asking again.
        var refused: Set<UUID> = []
        var connected = true
        while connected, let e = entries.first(where: { $0.owed && !refused.contains($0.key) }) {
            switch await attempt(e) {
            case .landed: break
            case .refused: refused.insert(e.key)
            case .unreachable: connected = false
            }
        }
        draining = false
        guard entries.contains(where: \.owed) else { failedRounds = 0; return }
        failedRounds += 1
        let wait = retryDelay(failedRounds)
        retry = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled else { return }
            self?.retry = nil
            self?.flush()
        }
    }

    private enum Outcome { case landed, refused, unreachable }

    /// Send what `e` owes: the set, with any edit already made to it, or an edit to a set the server has.
    private func attempt(_ e: Entry) async -> Outcome {
        let answer = await send(request(e))
        guard let i = entries.firstIndex(where: { $0.key == e.key }) else { return .landed }
        let what = e.reportID == nil ? "set-report" : e.deleted ? "set-remove" : "set-correct"
        var about = ["reps": "\(e.corrected ?? e.reps)", "occurred_at": e.occurredAt]
        if let id = e.reportID { about["report"] = "\(id)" }

        switch answer {
        case .done(let body):
            if e.reportID == nil {
                guard let row = Self.row(body) else {
                    // Taken, but without a row there is no knowing what was stored.
                    return missed(i, what, about, "no report id in the answer", .refused)
                }
                entries[i].reportID = row.id
                entries[i].storedCorrected = row.corrected
                entries[i].storedDeleted = row.deleted
            } else {
                entries[i].storedCorrected = e.corrected
                entries[i].storedDeleted = e.deleted
            }
            if e.misses > 0 {
                log("\(what)-late", about.merging([
                    "misses": "\(e.misses)", "waited_s": "\(Int(Date().timeIntervalSince(e.queued)))"]) { a, _ in a }, .warn)
            }
            entries[i].misses = 0
            store(entries[i])
            return .landed

        case .unreachable(let why):
            return missed(i, what, about, why, .unreachable)

        case .refused(let why, final: false):
            return missed(i, what, about, why, .refused)

        case .refused(let why, final: true):
            // It would be refused every time. The set is set aside on disk rather than deleted; an edit
            // is dropped, and the line below says what it was.
            log("\(what)-failed", about.merging(["error": why, "final": "yes"]) { a, _ in a }, .error)
            if e.reportID == nil {
                setAside(file(e.key))
                entries.remove(at: i)
            } else {
                entries[i].storedCorrected = entries[i].corrected
                entries[i].storedDeleted = entries[i].deleted
                store(entries[i])
            }
            return .landed
        }
    }

    private func missed(_ i: Int, _ what: String, _ about: [String: String], _ why: String,
                        _ outcome: Outcome) -> Outcome {
        entries[i].misses += 1
        store(entries[i])
        if reportsFailure(entries[i].misses) {
            let fields = about.merging(["error": why, "misses": "\(entries[i].misses)"]) { a, _ in a }
            // No connection is what the queue is for, and landing late is counted when it lands.
            if outcome == .unreachable { log("\(what)-retry", fields, .note) }
            else { log("\(what)-failed", fields, .error) }
        }
        return outcome
    }

    private func request(_ e: Entry) -> Request {
        var body: [String: Any] = [:]
        if let c = e.corrected { body["corrected_reps"] = c }
        if e.deleted { body["deleted"] = true }
        var route = "report", method = "POST"
        if let id = e.reportID {
            route = "report?id=\(id)"
            method = "PATCH"
        } else {
            body["reps"] = e.reps
            body["occurred_at"] = e.occurredAt
            body["session"] = e.session
            body["algorithm"] = e.algorithm
        }
        return Request(route: route, method: method,
                       body: (try? JSONSerialization.data(withJSONObject: body)) ?? Data())
    }

    private static func row(_ body: Data) -> (id: Int, corrected: Int?, deleted: Bool)? {
        guard let rows = try? JSONSerialization.jsonObject(with: body) as? [[String: Any]],
              let r = rows.first, let id = r["id"] as? Int else { return nil }
        return (id, r["corrected_reps"] as? Int, r["deleted"] as? Bool ?? false)
    }

    // MARK: - disk

    private func file(_ key: UUID) -> URL? { directory?.appendingPathComponent("\(key.uuidString).json") }

    /// The file is there exactly while something is owed.
    private func store(_ e: Entry) {
        do {
            guard let directory, let f = file(e.key) else { throw CocoaError(.fileNoSuchFile) }
            if e.owed {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                try JSONEncoder().encode(e).write(to: f, options: .atomic)
            } else if FileManager.default.fileExists(atPath: f.path) {
                try FileManager.default.removeItem(at: f)
            }
        } catch {
            log("set-queue-failed", ["reps": "\(e.reps)", "error": String(String(describing: error).prefix(120))], .error)
        }
    }

    private func load() {
        guard let directory,
              let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        else { return }
        for f in files where f.pathExtension == "json" {
            if let d = try? Data(contentsOf: f), let e = try? JSONDecoder().decode(Entry.self, from: d) {
                entries.append(e)
            } else {
                log("set-queue-unreadable", ["file": f.lastPathComponent], .error)
                setAside(f)
            }
        }
        entries.sort { $0.queued < $1.queued }
    }

    /// Out of the queue, still on disk for whoever looks into it.
    private func setAside(_ f: URL?) {
        guard let f, FileManager.default.fileExists(atPath: f.path) else { return }
        do { try FileManager.default.moveItem(at: f, to: f.appendingPathExtension("bad")) }
        catch { log("set-queue-failed", ["file": f.lastPathComponent, "error": String(String(describing: error).prefix(120))], .error) }
    }
}
