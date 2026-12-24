import Foundation

/// When a read of the hub that got no answer (a timeout, no signal) is tried again, and which misses are
/// reported (docs/DOOR.md § Elevator unlock). An answer of any status ends it: that is the caller's to judge.
enum RetriedRead {
    /// How long to wait before each further try.
    static let after: [TimeInterval] = [30, 60, 120]

    enum Report: Equatable {
        case missed(String)        // the first try got no answer: counted
        case gaveUp(Int, String)   // no try did: an error
    }

    /// The answer, or nil when none came, the task was cancelled, or it stopped being `needed`. A read that is
    /// not `needed` is tried once: whoever asked will ask again.
    @MainActor
    static func run<T>(needed: () -> Bool,
                       sleep: (TimeInterval) async -> Void = { try? await Task.sleep(for: .seconds($0)) },
                       report: (Report) -> Void,
                       fetch: () async throws -> T) async -> T? {
        for n in 0...after.count {
            do { return try await fetch() } catch {
                if Task.isCancelled { return nil }
                if n == 0 { report(.missed(error.localizedDescription)) }
                guard needed() else { return nil }
                guard n < after.count else { report(.gaveUp(n + 1, error.localizedDescription)); return nil }
                await sleep(after[n])
                guard !Task.isCancelled, needed() else { return nil }
            }
        }
        return nil
    }
}
