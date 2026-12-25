#!/bin/sh
# Compiles the watch's list of read marks the hub has not confirmed with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/owed-reads"
swiftc -O -o "$out" Watch/OwedReads.swift tests/owed-reads/main.swift
"$out"
