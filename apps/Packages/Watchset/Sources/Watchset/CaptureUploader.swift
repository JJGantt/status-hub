import Foundation
import RepCounter
import SessionCore

/// Ships every recognised set to Supabase as a raw CSV.
///
/// Without this a wrong count in the gym teaches nothing — the number is all you
/// get, and the recording that produced it is gone. With it, a miscount becomes a
/// file that can be replayed against the algorithm the same day.
///
/// Objects land at `workset/sensor_capture/<session>/motion.csv`, and the column order
/// matches the reference recordings exactly, so the analysis tooling reads these with
/// no modification.
enum CaptureUploader {

    /// Kept on disk until the server has it. 409 means this session is already stored:
    /// the function never overwrites a recording.
    private static let queue = UploadQueue(directory: DataLayer.directory("watchset-pending"), log: WatchsetHost.queueLog) {
        await DataLayer.send("capture?session=\($0)", "POST", contentType: "text/csv", body: $1, ok: [409])
    }

    static func upload(_ samples: [MotionSample], verdict: CountedSet?,
                       exercise: String? = nil, weightLbs: Double? = nil,
                       cancelled: Bool = false) {
        guard samples.count > 8 else { return }
        Task {
            await queue.add(at: Date()) { session in
                Data(CaptureFormat.csv(samples, session: session, verdict: verdict,
                                       exercise: exercise, weightLbs: weightLbs,
                                       cancelled: cancelled).utf8)
            }
        }
    }

    static func flush() { Task { await queue.flush() } }
}
