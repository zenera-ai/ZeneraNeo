#!/usr/bin/env bash
#
# Runs the Gym state experiments in three phases: write, restart keeping the
# world, restart resetting it. Results land in .tmp/exp/<phase>.json.
#
#   scripts/gym-experiments.sh [--scripted] [--seed N]
#
set -eu
cd "$(dirname "$0")/.."
ARGS="$*"
OUT="${EXP_OUT:-.tmp/exp}"
rm -rf "$OUT"
mkdir -p "$OUT"

# shellcheck disable=SC2086
scripts/gym-up.sh $ARGS
node gym/experiments.ts --phase write --out "$OUT"

# shellcheck disable=SC2086
scripts/gym-up.sh $ARGS --keep
node gym/experiments.ts --phase after-keep --out "$OUT"

# shellcheck disable=SC2086
scripts/gym-up.sh $ARGS
node gym/experiments.ts --phase after-reset --out "$OUT"
scripts/gym-down.sh
