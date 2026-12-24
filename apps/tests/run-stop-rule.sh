#!/bin/sh
# Compiles the watch's rule for where the stop button shows with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/stop-rule"
swiftc -O -o "$out" Watch/StopRule.swift tests/stop-rule/main.swift
"$out"
