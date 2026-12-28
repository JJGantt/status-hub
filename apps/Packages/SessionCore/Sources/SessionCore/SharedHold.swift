/// One hold (the app's workout session) shared by several holders: taken for each, given back only when
/// the last lets go, so stopping a recording cannot end the session a running count depends on.
@MainActor
public final class SharedHold {
    private var holders: Set<ObjectIdentifier> = []
    private let take: @MainActor () async -> String?
    private let giveBack: @MainActor () -> Void

    /// `take` answers nil once the hold is on, else why it is not.
    public init(take: @escaping @MainActor () async -> String?, giveBack: @escaping @MainActor () -> Void) {
        self.take = take
        self.giveBack = giveBack
    }

    public func acquire(_ holder: AnyObject) async -> String? {
        holders.insert(ObjectIdentifier(holder))
        return await take()
    }

    /// The hold may have been lost to something else since it was taken: take it again for whoever still
    /// needs it. `take` answers at once when it was not lost.
    public func retake() async {
        guard !holders.isEmpty else { return }
        _ = await take()
    }

    public func release(_ holder: AnyObject) {
        guard holders.remove(ObjectIdentifier(holder)) != nil, holders.isEmpty else { return }
        giveBack()
    }
}
