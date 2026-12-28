#!/bin/sh
# Compiles the rule for taking the microphone back after an interruption with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/retake-rule"
swiftc -O -o "$out" Sources/RetakeRule.swift tests/retake-rule/main.swift
"$out"
