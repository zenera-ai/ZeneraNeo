#!/usr/bin/env bash
# Stops what scripts/gym-up.sh started, by the pids it recorded.
set -u
cd "$(dirname "$0")/.."
for name in gym stub; do
    pidfile=".tmp/$name.pid"
    if [ -f "$pidfile" ]; then
        pid=$(cat "$pidfile")
        kill "$pid" 2>/dev/null && echo "stopped $name ($pid)"
        for _ in $(seq 1 20); do
            kill -0 "$pid" 2>/dev/null || break
            sleep 0.2
        done
        rm -f "$pidfile"
    fi
done
