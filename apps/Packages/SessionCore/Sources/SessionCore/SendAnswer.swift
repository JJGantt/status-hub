import Foundation

/// What became of one request sent from a queue.
public enum SendAnswer: Sendable, Equatable {
    /// Accepted. The body is what the server answered.
    case done(Data)
    /// No answer at all: no connection, or one that dropped. The server may or may not have it.
    case unreachable(String)
    /// The server answered and did not take it. `final` when the same request can never be taken, so
    /// sending it again is pointless; otherwise it may be taken later (a sign-in, a restart).
    case refused(String, final: Bool)

    /// The statuses that are about the request itself rather than the moment it was sent.
    private static let finalStatuses: Set<Int> = [400, 404, 409, 413, 415, 422]

    /// `ok` names statuses besides 2xx that mean the server already has it.
    public static func http(_ status: Int, _ body: Data, ok: Set<Int> = []) -> SendAnswer {
        if (200..<300).contains(status) || ok.contains(status) { return .done(body) }
        return .refused("HTTP \(status)", final: finalStatuses.contains(status))
    }
}

/// How a line a queue logs is treated by the app's log.
public enum QueueLine: Sendable, Equatable {
    /// Kept, never raised.
    case note
    /// Something went wrong and was put right by the queue: counted, not raised.
    case warn
    /// Raised.
    case error
}

/// `event`, its fields, and how it is treated.
public typealias QueueLog = @Sendable (_ event: String, _ fields: [String: String], _ line: QueueLine) -> Void

/// True on the 1st, 2nd, 4th, 8th … failure in a row, so a queue that keeps failing keeps being reported
/// without a line for every attempt.
func reportsFailure(_ n: Int) -> Bool { n > 0 && n & (n - 1) == 0 }
