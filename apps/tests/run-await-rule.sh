#!/bin/sh
# Compiles the watch's rule for letting go of an awaited follow-up with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/await-rule"
swiftc -O -o "$out" Watch/AwaitRule.swift tests/await-rule/main.swift
"$out"
