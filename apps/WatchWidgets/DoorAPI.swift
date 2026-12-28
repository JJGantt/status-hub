import Foundation

/// The front door (a SwitchBot lock), through the hub's `GET` / `POST /api/door` (server
/// routes/switchbot.js). Compiled into the app and the widget extension: the Control Center toggle
/// reads and sets it from the extension's own process, the door sheet from the app's.
enum DoorAPI {
    struct State: Decodable {
        let lock: String?
        let door: String?
        let battery: Int?
        let stale: Bool?
        var locked: Bool { lock == "locked" }
    }

    enum Failure: Error { case noToken, status(Int) }

    static func get() async throws -> State {
        try await call("GET", nil)
    }

    /// Locks or unlocks; the hub answers once the lock reports the new state.
    static func set(locked: Bool) async throws -> State {
        try await call("POST", ["action": locked ? "lock" : "unlock"])
    }

    /// A failure in the widget extension, for the hub's client log, which reports it (server lib/clientfail.js).
    /// The app's door sheet uses `Hub.log`. The door is the extension's only request, so this is every failure it
    /// can have besides its own crash (`ended`).
    static func report(_ event: String, _ error: Error, file: String = #fileID, at: Int = #line) async {
        await say(event, ["via": "control", "error": String(describing: error).prefix(120).description,
                          "diagnostic": CrashReport.failure(error, file: file, line: at).json])
    }

    /// How an earlier run of the extension ended (`CrashReport.start`).
    static func ended(_ r: CrashReport) async { await say("app-\(r.kind)", ["page": "widgets", "diagnostic": r.json]) }

    /// Kept until the hub has it, and sent with the next one: a failure is often the network's. Without a token
    /// nothing can reach the hub, so it waits for one.
    private static let kept = "door_log_outbox"
    private static func say(_ event: String, _ fields: [String: Any]) async {
        let line = fields.merging(["src": "watch", "ev": event, "level": "error", "t": ISO8601DateFormatter().string(from: Date()),
                                   "build": CrashReport.build ?? "?"]) { _, b in b }
        guard let data = try? JSONSerialization.data(withJSONObject: line), let text = String(data: data, encoding: .utf8) else { return }
        let lines = ((UserDefaults.standard.stringArray(forKey: kept) ?? []) + [text]).suffix(20)
        UserDefaults.standard.set(Array(lines), forKey: kept)
        guard let token = HubToken.get() else { return }
        var r = URLRequest(url: URL(string: Auth.host + "/api/clientlog")!)
        r.httpMethod = "POST"
        r.timeoutInterval = 15
        r.setValue(token, forHTTPHeaderField: "X-Hub-Token")
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try? JSONSerialization.data(withJSONObject: ["lines": lines.compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) }])
        guard let (_, resp) = try? await URLSession.shared.data(for: r), (resp as? HTTPURLResponse)?.statusCode == 204 else { return }
        let sent = Set(lines)
        UserDefaults.standard.set((UserDefaults.standard.stringArray(forKey: kept) ?? []).filter { !sent.contains($0) }, forKey: kept)
    }

    private static func call(_ method: String, _ body: [String: String]?) async throws -> State {
        guard let token = HubToken.get() else { throw Failure.noToken }
        var r = URLRequest(url: URL(string: Auth.host + "/api/door")!)
        r.httpMethod = method
        // The hub confirms a command against the lock itself, which can take up to 15s.
        r.timeoutInterval = 30
        r.setValue(token, forHTTPHeaderField: "X-Hub-Token")
        if let body {
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await URLSession.shared.data(for: r)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else { throw Failure.status(code) }
        return try JSONDecoder().decode(State.self, from: data)
    }
}
