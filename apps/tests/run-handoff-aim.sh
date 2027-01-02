#!/bin/sh
# Compiles the handoff screen's target and picture rules with their cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/handoff-aim"
swiftc -O -o "$out" Watch/HandoffAim.swift tests/handoff-aim/main.swift
"$out"
