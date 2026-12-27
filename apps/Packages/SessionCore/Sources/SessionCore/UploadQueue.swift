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
    private var draining = false
    private var lastSecond = 0
    /// Refusals already reported since launch, so one that repeats at every flush is one line.
    private var reported: Set<String> = []

    public init(directory: URL?, log: @escaping QueueLog,
                send: @escaping @Sendable (_ name: String, _ body: Data) async -> SendAnswer) {
        self.directory = directory
        self.log = log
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

    /// Send everything waiting, oldest first, one at a time. Stops at the first with no connection.
    public func flush() async {
        guard !draining, let directory else { return }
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
                do { try FileManager.default.removeItem(at: f) }
                catch { log("capture-queue-failed", ["session": name, "error": Self.describe(error)], .error) }
            case .unreachable(let why):
                log("capture-upload-retry", ["session": name, "error": why], .note)
                return
            case .refused(let why, let final):
                if reported.insert(name).inserted {
                    log("capture-upload-failed", ["session": name, "error": why, "final": final ? "yes" : "no"], .error)
                }
                // It would be refused at every flush, so it leaves the queue; the file stays on the watch.
                if final {
                    do { try FileManager.default.moveItem(at: f, to: f.appendingPathExtension("refused")) }
                    catch { log("capture-queue-failed", ["session": name, "error": Self.describe(error)], .error) }
                }
            }
        }
    }

    private func waiting(_ directory: URL) -> [URL] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "csv" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    private static func describe(_ error: Error) -> String { String(String(describing: error).prefix(120)) }
}
