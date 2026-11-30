#!/bin/sh
# Compiles the watch thread's order rules with their cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/thread-order"
swiftc -O -o "$out" Watch/ThreadOrder.swift tests/thread-order/main.swift
"$out"
