#if os(iOS)
import Foundation
import MetricKit

/// The app's own deaths, reported. A crash, a hang, or a kill for CPU or disk use leaves no line of its
/// own: the process is gone before it can say anything, so on the hub it looks exactly like the app being
/// swiped away (a native recording's stream going silent, `[voice-chunk] … went silent mid-recording`).
/// iOS writes a diagnostic for each and hands it to MetricKit when the app next runs; each one goes to
/// `/api/clientlog` as an error (`app-crash`, `app-hang`, `app-cpu-exception`, `app-disk-exception`),
/// so it reaches the responder. Memory (jetsam) kills produce no diagnostic and stay unseen here.
final class Diagnostics: NSObject, MXMetricManagerSubscriber {
    static let shared = Diagnostics()

    func start() {
        MXMetricManager.shared.add(self)
        // Delivered before this launch subscribed: MetricKit keeps them and hands them over here too.
        didReceive(MXMetricManager.shared.pastDiagnosticPayloads)
    }

    func didReceive(_ payloads: [MXMetricPayload]) {}

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        for p in payloads {
            let window = ["from": stamp(p.timeStampBegin), "to": stamp(p.timeStampEnd)]
            for d in p.crashDiagnostics ?? [] {
                var f = common(d, window)
                if let t = d.exceptionType { f["exception_type"] = t }
                if let c = d.exceptionCode { f["exception_code"] = c }
                if let s = d.signal { f["signal"] = s }
                if let r = d.terminationReason { f["termination"] = String(r.prefix(300)) }
                if let m = d.virtualMemoryRegionInfo { f["vm_region"] = String(m.prefix(200)) }
                ClientLog.fail("app-crash", f)
            }
            for d in p.hangDiagnostics ?? [] {
                var f = common(d, window)
                f["hang_s"] = d.hangDuration.converted(to: .seconds).value
                ClientLog.fail("app-hang", f)
            }
            for d in p.cpuExceptionDiagnostics ?? [] {
                var f = common(d, window)
                f["cpu_s"] = d.totalCPUTime.converted(to: .seconds).value
                f["sampled_s"] = d.totalSampledTime.converted(to: .seconds).value
                ClientLog.fail("app-cpu-exception", f)
            }
            for d in p.diskWriteExceptionDiagnostics ?? [] {
                var f = common(d, window)
                f["written_mb"] = d.totalWritesCaused.converted(to: .megabytes).value
                ClientLog.fail("app-disk-exception", f)
            }
        }
    }

    /// What every diagnostic carries: the build it happened in, and the frames of the thread that died,
    /// symbolicated only as far as the app's own image names (a JSON call-stack tree, cut short).
    private func common(_ d: MXDiagnostic, _ window: [String: String]) -> [String: Any] {
        var f: [String: Any] = window
        f["app_build"] = d.metaData.applicationBuildVersion
        f["os"] = d.metaData.osVersion
        if let stack = (d as? MXCrashDiagnostic)?.callStackTree ?? (d as? MXHangDiagnostic)?.callStackTree,
           let text = String(data: stack.jsonRepresentation(), encoding: .utf8) {
            f["stack"] = String(text.prefix(4000))
        }
        return f
    }

    private func stamp(_ d: Date) -> String { ISO8601DateFormatter().string(from: d) }
}
#endif
