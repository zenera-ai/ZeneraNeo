#!/usr/bin/env bash
#
# Starts the simulated mail and calendar APIs for this project.
#
#   scripts/gym-up.sh                 real Gym, with the model your zen keyring has
#   scripts/gym-up.sh --scripted      real Gym, with the deterministic scripted model
#                                     (no key needed; see gym/scripted-model.ts)
#
# Options: --seed N (world seed, default 7)  --port N (default 8787)  --padding N
#          --empty (empty mailbox)  --keep (keep the world instead of --reset)
#          --unseeded (do not pass --seed to Gym: ids and paging cuts vary per request)
#
# Gym listens on 127.0.0.1 only: agents never reach it directly. They reach
# the policy gateway (scripts/gateway.ts), which is the only client of Gym.

set -eu
cd "$(dirname "$0")/.."

SCRIPTED=0
SEED=7
PORT=8787
STUB_PORT=8799
PADDING=""
EMPTY=""
RESET="--reset"
GYM_SEED=1
while [ $# -gt 0 ]; do
    case "$1" in
        --scripted) SCRIPTED=1 ;;
        --seed) SEED="$2"; shift ;;
        --port) PORT="$2"; shift ;;
        --padding) PADDING="--padding $2"; shift ;;
        --empty) EMPTY="--empty" ;;
        --keep) RESET="" ;;
        --unseeded) GYM_SEED=0 ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done

ZEN="${ZEN:-zen}"
TMP=.tmp
mkdir -p "$TMP"
scripts/gym-down.sh >/dev/null 2>&1 || true

# A reset world gets a fresh request log too, so the log is this run's alone.
if [ -n "$RESET" ]; then
    rm -rf "$TMP/gym-requests"
fi

MODEL_FLAG=""
if [ "$SCRIPTED" = 1 ]; then
    # shellcheck disable=SC2086
    node gym/make-world.ts --seed "$SEED" --out "$TMP/world.json" $PADDING $EMPTY
    STUB_WORLD="$TMP/world.json" STUB_LOG="$TMP/stub.log" \
        nohup node gym/scripted-model.ts --port "$STUB_PORT" >"$TMP/stub.out" 2>&1 &
    echo $! >"$TMP/stub.pid"
    export OPENAI_BASE_URL="http://127.0.0.1:$STUB_PORT/v1"
    export OPENAI_API_KEY="stub-not-a-real-key"
    MODEL_FLAG="--model openai-compatible/scripted"
    # A scripted run gets its own handler cache: hand-written handlers must not
    # be mixed with ones a real model wrote.
    CACHE="--cache $TMP/gym-cache-scripted"
else
    CACHE=""
fi

# shellcheck disable=SC2086
nohup $ZEN gym serve \
    --schema ../../mock-apis/specs \
    --story gym/story.md \
    --world "$TMP/gym-world.sqlite" \
    $RESET $MODEL_FLAG $CACHE \
    $([ "$GYM_SEED" = 1 ] && echo "--seed $SEED") \
    --host 127.0.0.1 \
    --port "$PORT" \
    --requests-dir "$TMP/gym-requests" \
    >"$TMP/gym.out" 2>&1 &
echo $! >"$TMP/gym.pid"

for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:$PORT/__gym/health" >/dev/null 2>&1; then
        echo "gym listening on http://127.0.0.1:$PORT (log: $TMP/gym.out)"
        exit 0
    fi
    sleep 0.5
done
echo "gym did not come up; see $TMP/gym.out" >&2
exit 1
