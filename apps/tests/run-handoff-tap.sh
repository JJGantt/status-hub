#!/bin/bash
# Builds the watch app, installs it on a watch simulator and aims and clicks on a handoff a local stand-in for the hub
# serves. Needs a watchOS runtime. About two minutes. SHOTS=<folder> keeps its screenshots there.
set -euo pipefail
cd "$(dirname "$0")/.."
B=com.jaredgantt.statushub.watch
D="$HOME/Library/Developer/Xcode/DerivedData/StatusHub-stop-tap"
T="$(mktemp -d)"; S=; trap '[ -z "$S" ] || kill "$S"; rm -r "$T"' EXIT
U="$(xcrun simctl list devices available | sed -nE 's/^ *Apple Watch.*\(46mm\) \(([0-9A-F-]{36})\).*/\1/p' | head -1)"
[ -n "$U" ] || { echo "no 46mm watch simulator"; exit 1; }
xcodebuild -project StatusHub.xcodeproj -scheme StatusHubWatch -destination 'generic/platform=watchOS Simulator' \
  -derivedDataPath "$D" CODE_SIGNING_ALLOWED=NO ENABLE_DEBUG_DYLIB=NO build > "$T/build.log" 2>&1 || { grep error: "$T/build.log" || tail -20 "$T/build.log"; exit 1; }
cp -R "$D/Build/Products/Debug-watchsimulator/StatusHubWatch.app" "$T/w.app"
# As run-stop-tap.sh: a watch-only app that cannot ask for the location. And plain http, to the stand-in.
P="$T/w.app/Info.plist"
/usr/libexec/PlistBuddy -c 'Delete :WKCompanionAppBundleIdentifier' "$P"
plutil -replace WKWatchOnly -bool true "$P"
plutil -replace NSAppTransportSecurity -json '{"NSAllowsArbitraryLoads":true}' "$P"
for k in NSLocationWhenInUseUsageDescription NSLocationAlwaysAndWhenInUseUsageDescription; do plutil -remove "$k" "$P" 2>/dev/null || true; done
for x in "$T"/w.app/PlugIns/*.appex; do codesign -f -s - "$x"; done; codesign -f -s - "$T/w.app"
xcrun simctl bootstatus "$U" -b > /dev/null
xcrun simctl install "$U" "$T/w.app"
cp tests/handoff-tap/* "$T/"
(cd "$T" && xcodegen generate > /dev/null)
python3 "$T/server.py" > "$T/port" & S=$!
until [ -s "$T/port" ]; do sleep 0.1; done
export TEST_RUNNER_HUB_HOST="http://127.0.0.1:$(cat "$T/port")"
xcodebuild test -project "$T/UI.xcodeproj" -scheme T -destination "id=$U" -resultBundlePath "$T/r.xcresult" > "$T/ui.log" 2>&1 && ok=0 || ok=1
grep -E "error:|Test Case.*(passed|failed)|\*\* TEST" "$T/ui.log" || tail -20 "$T/ui.log"
[ -z "${SHOTS:-}" ] || xcrun xcresulttool export attachments --path "$T/r.xcresult" --output-path "$SHOTS" > /dev/null
xcrun simctl uninstall "$U" "$B"; xcrun simctl shutdown "$U"
exit $ok
