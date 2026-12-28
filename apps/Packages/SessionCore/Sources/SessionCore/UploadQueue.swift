import Foundation

/// Recordings waiting to be uploaded, one file each.
///
/// Written to disk before anything is sent and removed only once the server has it, so a recording made
/// with no connection, or by an app killed mid-upload, goes later. An actor, so building a recording's
/// text and writing it (thousands of formatted rows) never runs on the main thread.
public actor UploadQueue {
    private let directory: URL?
    private let send: @Sendable (_ name: String, _ body: Data) async -> SendAnswer
    private let log: QueueLog
    private let retryDelay: @Sendable (Int) -> Duration
    private var draining = false
    private var lastSecond = 0
    /// Recordings already reported since launch, so one that is refused at every round is one line.
    private var reported: Set<String> = []
    /// The wait after a refusal. Nothing is sent until it is over, whoever asks.
    private var retry: Task<Void, Never>?
    /// Rounds in a row that a refusal ended with nothing stored.
    private var refusedRounds = 0
    /// Refusals per recording. The least refused goes first, so one the server cannot take never holds
    /// the others back.
    private var refusals: [String: Int] = [:]

    public init(directory: URL?, log: @escaping QueueLog,
                retryDelay: @escaping @Sendable (Int) -> Duration = { .seconds(min(300, 5 * (1 << min($0 - 1, 6)))) },
                send: @escaping @Sendable (_ name: String, _ body: Data) async -> SendAnswer) {
        self.directory = directory
        self.log = log
        self.retryDelay = retryDelay
        self.send = send
    }

    /// Queue a recording made at `at` and send what is waiting. It is named by its second, and no two
    /// share a name: the next free second is taken, since the server never overwrites a recording.
    public func add(at: Date, body: @Sendable (_ name: String) -> Data) async {
        lastSecond = max(Int(at.timeIntervalSince1970), lastSecond + 1)
        let name = "unlabeled_0_\(lastSecond)"
        do {
            guard let directory else { throw CocoaError(.fileNoSuchFile) }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try body(name).write(to: directory.appendingPathComponent("\(name).csv"), options: .atomic)
        } catch {
            log("capture-queue-failed", ["session": name, "error": Self.describe(error)], .error)
        }
        await flush()
    }

    /// Send everything waiting, oldest first, one at a time. Stops at the first with no connection, and at
    /// the first refusal that may pass, which would meet the rest too; the next round then waits, longer
    /// each time.
    public func flush() async {
        guard !draining, retry == nil, let directory else { return }
        draining = true
        defer { draining = false }
        var tried: Set<String> = []
        while let f = waiting(directory).first(where: { !tried.contains($0.lastPathComponent) }) {
            tried.insert(f.lastPathComponent)
            let name = f.deletingPathExtension().lastPathComponent
            let body: Data
            do { body = try Data(contentsOf: f) }
            catch {
                if reported.insert(name).inserted {
                    log("capture-queue-failed", ["session": name, "error": Self.describe(error)], .error)
                }
                continue
            }
            switch await send(name, body) {
            case .done:
                refusedRounds = 0
                refusals[name] = nil
                do { try FileManager.default.removeItem(at: f) }
                catch { log("capture-queue-failed", ["session": name, "error": Self.describe(error)], .error) }
            case .unreachable(let why):
                log("capture-upload-retry", ["session": name, "error": why], .note)
                return
            case .refused(let why, let final):
                if reported.insert(name).inserted {
                    log("capture-upload-failed", ["session": name, "error": why, "final": final ? "yes" : "no"], .error)
                }
                // One refused for good leaves the queue; the file stays on the watch.
                guard final else {
                    refusals[name, default: 0] += 1
                    return waitAfterRefusal()
                }
                do { try FileManager.default.moveItem(at: f, to: f.appendingPathExtension("refused")) }
                catch { log("capture-queue-failed", ["session": name, "error": Self.describe(error)], .error) }
            }
        }
    }

    private func waitAfterRefusal() {
        refusedRounds += 1
        let wait = retryDelay(refusedRounds)
        retry = Task { [weak self] in
            try? await Task.sleep(for: wait)
            await self?.waited()
        }
    }

    private func waited() async {
        retry = nil
        await flush()
    }

    private func waiting(_ directory: URL) -> [URL] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "csv" }.sorted {
            let a = refusals[$0.deletingPathExtension().lastPathComponent] ?? 0
            let b = refusals[$1.deletingPathExtension().lastPathComponent] ?? 0
            return a == b ? $0.lastPathComponent < $1.lastPathComponent : a < b
        }
    }

    private static func describe(_ error: Error) -> String { String(String(describing: error).prefix(120)) }
}
