import Foundation
import SessionCore

/// What the app running Watchset provides. Watchset holds no workout session, credential or log
/// of its own: one app can hold a workout at a time, and the app already holds one (its workout
/// hold) and talks to the hub. Set once at launch with `WatchsetHost.install`.
public struct WatchsetHost: Sendable {
    /// Hold a workout session for capture; nil once it is holding, else why it could not.
    public var hold: @MainActor @Sendable () async -> String?
    /// Capture no longer needs the session. The app decides whether it keeps holding it.
    public var release: @MainActor @Sendable () -> Void
    /// A request to the `workset` routes (`report`, `report?id=`, `watcher`, `capture?session=`),
    /// authenticated however the app authenticates. Nil when it cannot be built (no credential yet).
    public var request: @Sendable (_ route: String, _ method: String, _ contentType: String, _ body: Data?) -> URLRequest?
    /// True while the app is using the audio session itself (a recording, a spoken reply), so the
    /// rep feedback plays inside it rather than reconfiguring or releasing it.
    public var audioInUse: @MainActor @Sendable () -> Bool
    /// A line in the app's log. `error` lines are reported as failures.
    public var log: @Sendable (_ event: String, _ fields: [String: String]) -> Void

    public init(hold: @escaping @MainActor @Sendable () async -> String?,
                release: @escaping @MainActor @Sendable () -> Void,
                request: @escaping @Sendable (String, String, String, Data?) -> URLRequest?,
                audioInUse: @escaping @MainActor @Sendable () -> Bool,
                log: @escaping @Sendable (String, [String: String]) -> Void) {
        self.hold = hold
        self.release = release
        self.request = request
        self.audioInUse = audioInUse
        self.log = log
    }

    /// Set once, at launch, before any screen of Watchset exists; read from any thread after.
    nonisolated(unsafe) static var current: WatchsetHost?

    @MainActor public static func install(_ host: WatchsetHost) { current = host }

    /// A failure, as a line the app's log reports (`level: error`). Every way a set, a report edit, a
    /// recording or the rep sounds did not happen goes through here.
    /// `at` is the file and line it is said from.
    static func fail(_ event: String, _ fields: [String: String] = [:], file: String = #fileID, line: Int = #line) {
        current?.log(event, fields.merging(["level": "error", "at": "\(file):\(line)"]) { _, b in b })
    }

    /// The queues' lines (SessionCore), in the levels the app's log knows.
    static let queueLog: QueueLog = { event, fields, line in
        switch line {
        case .note: current?.log(event, fields)
        case .warn: current?.log(event, fields.merging(["level": "warn"]) { _, b in b })
        case .error: fail(event, fields)
        }
    }
}

/// Whether the app is holding the workout session, as the screens show it. The app sets it whenever
/// its hold starts or ends, including when something else ends it.
@MainActor
public final class KeepAlive: ObservableObject {
    public static let shared = KeepAlive()
    @Published public private(set) var isHolding = false

    public func update(holding: Bool) { if isHolding != holding { isHolding = holding } }

    /// The app's session, shared by the counter and the recorder.
    let hold = SharedHold(take: {
        guard let host = WatchsetHost.current else { return "no host" }
        return await host.hold()
    }, giveBack: { WatchsetHost.current?.release() })
}

/// The `workset` routes, through the app.
enum DataLayer {
    /// `ok` names statuses besides 2xx that mean the server already has what was sent.
    static func send(_ route: String, _ method: String, contentType: String = "application/json",
                     body: Data?, ok: Set<Int> = []) async -> SendAnswer {
        guard let req = WatchsetHost.current?.request(route, method, contentType, body) else {
            return .refused("no token", final: false)
        }
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            return .http((resp as? HTTPURLResponse)?.statusCode ?? 0, data, ok: ok)
        } catch {
            return .unreachable(String(String(describing: error).prefix(120)))
        }
    }

    /// Where a queue keeps what it has not sent.
    static func directory(_ name: String) -> URL? {
        do {
            return try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                               appropriateFor: nil, create: true)
                .appendingPathComponent(name, isDirectory: true)
        } catch {
            WatchsetHost.fail("queue-directory-failed", ["queue": name, "error": String(String(describing: error).prefix(120))])
            return nil
        }
    }
}
