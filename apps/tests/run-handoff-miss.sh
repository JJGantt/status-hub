#!/bin/sh
# Compiles the log line for a failed handoff request with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/handoff-miss"
swiftc -O -o "$out" Watch/HandoffMiss.swift tests/handoff-miss/main.swift
"$out"
