#!/bin/sh
# Compiles the watch's reading of the pictures in the user's words with its cases and runs them on the Mac.
set -e
cd "$(dirname "$0")/.."
out="$(mktemp -d)/said-pictures"
swiftc -O -o "$out" Watch/SaidPictures.swift tests/said-pictures/main.swift
"$out"
