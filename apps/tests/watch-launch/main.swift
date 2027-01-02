// Cases for WatchLaunch: which refusals of the workout launch are the watch being locked.
import Foundation

var failed = 0
func check(_ ok: Bool, _ what: String) { if !ok { failed += 1; print("FAIL: \(what)") } }
func err(_ domain: String, _ code: Int) -> Error { NSError(domain: domain, code: code) }

check(WatchLaunch.locked(err("FBSOpenApplicationErrorDomain", 7)), "a locked watch is counted")
check(!WatchLaunch.locked(err("FBSOpenApplicationErrorDomain", 1)), "the watch refusing for another reason is raised")
check(!WatchLaunch.locked(err("com.apple.healthkit", 7)), "another domain's code 7 is raised")

print(failed == 0 ? "ok" : "\(failed) failed")
exit(failed == 0 ? 0 : 1)
