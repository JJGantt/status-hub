#!/bin/bash
# Builds the watch app, installs it on a watch simulator and taps its stop button on three pages while a
# reply plays. Needs a watchOS runtime and the hub (the voice is /api/tts). About two minutes.
set -euo pipefail
cd "$(dirname "$0")/.."
B=com.jaredgantt.statushub.watch
T="$(mktemp -d)"; trap 'rm -r "$T"' EXIT
U="$(xcrun simctl list devices available | sed -nE 's/.*Watch.*\(46mm\) \(([0-9A-F-]{36})\).*/\1/p' | head -1)"
[ -n "$U" ] || { echo "no 46mm watch simulator"; exit 1; }
xcodebuild -project StatusHub.xcodeproj -scheme StatusHubWatch -destination 'generic/platform=watchOS Simulator' \
  -derivedDataPath "$HOME/Library/Developer/Xcode/DerivedData/StatusHub-stop-tap" \
  CODE_SIGNING_ALLOWED=NO ENABLE_DEBUG_DYLIB=NO build > "$T/build.log" 2>&1 || { tail -20 "$T/build.log"; exit 1; }
cp -R "$HOME/Library/Developer/Xcode/DerivedData/StatusHub-stop-tap/Build/Products/Debug-watchsimulator/StatusHubWatch.app" "$T/w.app"
# An unpaired simulator takes only a watch-only app. With no location text the app cannot ask, and no
# prompt covers the page.
P="$T/w.app/Info.plist"
/usr/libexec/PlistBuddy -c 'Delete :WKCompanionAppBundleIdentifier' "$P"
plutil -replace WKWatchOnly -bool true "$P"
for k in NSLocationWhenInUseUsageDescription NSLocationAlwaysAndWhenInUseUsageDescription; do plutil -remove "$k" "$P" 2>/dev/null || true; done
for x in "$T"/w.app/PlugIns/*.appex; do codesign -f -s - "$x"; done; codesign -f -s - "$T/w.app"
xcrun simctl bootstatus "$U" -b > /dev/null
xcrun simctl install "$U" "$T/w.app"
xcrun simctl privacy "$U" grant microphone "$B"
cp tests/stop-tap/* "$T/"
(cd "$T" && xcodegen generate > /dev/null)
TEST_RUNNER_HUB_TOKEN="$(grep -E '^(TV_TOKEN|HUB_TOKEN)=' ../.env | head -1 | cut -d= -f2- | tr -d '"')"
export TEST_RUNNER_HUB_TOKEN
xcodebuild test -project "$T/UI.xcodeproj" -scheme T -destination "id=$U" > "$T/ui.log" 2>&1 && ok=0 || ok=1
grep -E "error:|Test Case.*(passed|failed)|\*\* TEST" "$T/ui.log" || tail -20 "$T/ui.log"
xcrun simctl uninstall "$U" "$B"; xcrun simctl shutdown "$U"
exit $ok
