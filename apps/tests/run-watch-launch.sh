#!/bin/sh
# Compiles the rule for a workout launch a locked watch refused with its cases, and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/watch-launch"
swiftc -O -o "$out" Shared/WatchLaunch.swift tests/watch-launch/main.swift
"$out"
