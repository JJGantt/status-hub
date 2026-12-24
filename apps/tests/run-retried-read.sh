#!/bin/sh
# Compiles the phone's rule for retrying a hub read with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/retried-read"
swiftc -O -o "$out" Sources/RetriedRead.swift tests/retried-read/main.swift
"$out"
