#!/bin/sh
# Compiles the phone's audio claim for a ring, what it does to the alarms iOS holds, and the watch's reading of an alarm's moment with their cases, and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/alarm-rule"
swiftc -O -o "$out" Shared/AlarmClaim.swift Shared/AlarmPlan.swift Watch/AlarmMoment.swift tests/alarm-rule/main.swift
"$out"
