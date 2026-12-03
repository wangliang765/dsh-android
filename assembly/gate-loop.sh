#!/usr/bin/env bash
# Answers DSH gate prompts in a loop while a model-driven turn runs, with a log
# so a failed approval window is diagnosable afterwards.
#
# Usage: M5_SERIAL=<serial> bash assembly/gate-loop.sh [iterations] [timeout_ms] [log]
set -u
SERIAL="${M5_SERIAL:?M5_SERIAL required}"
ITER="${1:-60}"
TIMEOUT_MS="${2:-10000}"
LOG="${3:-/tmp/dsh-gate-loop.log}"
: > "$LOG"
for i in $(seq 1 "$ITER"); do
  ts=$(date +%H:%M:%S)
  if out=$(M5_SERIAL="$SERIAL" TIMEOUT_MS="$TIMEOUT_MS" node "$(dirname "$0")/gate-answer.mjs" 2>&1); then
    echo "[$ts] #$i TAPPED: $out" >> "$LOG"
  else
    echo "[$ts] #$i none" >> "$LOG"
  fi
  sleep 0.5
done
echo "GATE_LOOP_DONE" >> "$LOG"