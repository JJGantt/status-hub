#!/bin/sh
# Compiles the rule for the hub page's process ending with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/page-process"
swiftc -O -o "$out" Sources/PageProcessRule.swift tests/page-process/main.swift
"$out"
