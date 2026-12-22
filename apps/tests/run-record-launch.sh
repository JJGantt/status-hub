#!/bin/sh
# Compiles the rule for a launch into recording with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/record-launch"
swiftc -O -o "$out" Sources/RecordLaunchRule.swift tests/record-launch/main.swift
"$out"
