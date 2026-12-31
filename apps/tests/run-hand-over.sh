#!/bin/sh
# Compiles the watch's rule for keeping a finished recording's microphone open with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/hand-over"
swiftc -O -o "$out" Watch/HandOver.swift tests/hand-over/main.swift
"$out"
