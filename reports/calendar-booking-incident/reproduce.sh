#!/usr/bin/env bash
# Reproduces, against an unmodified Zenera Gym, how a calendar booking can be confirmed by the
# API (HTTP 200 and an event id) and still be missing from the calendar afterwards, and why
# fetching the event by id cannot tell the difference.
#
# Requires: `zen` with @zenera/gym on PATH (tested with 1.4.2), curl, node, and a model key in
# zen's keyring (`zen key add ...`; Gym's own agents write the endpoint code and the data).
# The first run builds three endpoints and fills a fresh world, which takes a few minutes.
#
# Environment: PORT (default 8787), GYM_MODEL (e.g. anthropic/claude-sonnet-5-5; default: Gym's
# choice), OUT (where request dumps and logs go; default: a new temporary directory),
# KEEP_WORLD=1 to keep the world for inspection instead of deleting it.
set -euo pipefail

PORT="${PORT:-8787}"
BASE="http://127.0.0.1:${PORT}"
HERE="$(cd "$(dirname "$0")" && pwd)"
MOCK="$(cd "$HERE/../../examples/mock-apis" && pwd)"
WORLD="calendar-incident-$(date +%s)"
OUT="${OUT:-$(mktemp -d)}"
GYM_PID=""
FAILED=0

say() { printf '%s\n' "$*"; }
fail() { say "FAIL  $*"; FAILED=$((FAILED + 1)); }
pass() { say "PASS  $*"; }
port_in_use() { (exec 3<>"/dev/tcp/127.0.0.1/${PORT}") 2>/dev/null; }

cleanup() {
    local code=$?
    if [ -n "$GYM_PID" ] && kill -0 "$GYM_PID" 2>/dev/null; then
        kill "$GYM_PID" 2>/dev/null || true
        wait "$GYM_PID" 2>/dev/null || true
    fi
    # A server left running would answer the next run from this run's world.
    if port_in_use; then
        say "cleanup: port ${PORT} is still in use after stopping Gym" >&2
        code=1
    fi
    if [ "${KEEP_WORLD:-0}" != 1 ]; then
        zen gym world rm "$WORLD" >/dev/null 2>&1 || true
    fi
    say "evidence: ${OUT}"
    exit "$code"
}
trap cleanup EXIT INT TERM

# --- preflight ----------------------------------------------------------------------------
for tool in zen curl node; do
    command -v "$tool" >/dev/null || { say "missing: $tool" >&2; exit 2; }
done
if port_in_use; then
    say "port ${PORT} is already in use; stop that server or set PORT" >&2
    exit 2
fi
mkdir -p "$OUT"

# --- start Gym: example 02's mock, a fresh world, a fixed seed ------------------------------
# --seed 42 is what Gym's documentation recommends for asserting on data.
zen gym serve --schema "$MOCK/specs" --story "$MOCK/stories/northwind-launch.md" --docs "$MOCK/kb" \
    --world "$WORLD" --seed 42 --port "$PORT" --requests-dir "$OUT/gym-requests" \
    ${GYM_MODEL:+--model "$GYM_MODEL"} >"$OUT/gym.log" 2>&1 &
GYM_PID=$!
# Connection refused is expected until Gym has indexed the docs and is listening.
curl -fsS --retry 90 --retry-delay 2 --retry-connrefused "$BASE/__gym/health" >/dev/null 2>&1 ||
    { say "Gym did not become healthy; see $OUT/gym.log" >&2; exit 1; }
say "Gym is up on port ${PORT}, world ${WORLD}, seed 42"

# --- HTTP helpers (first calls are slow while Gym writes each endpoint's code) -------------
# json <file> <expression over r>: evaluate a JavaScript expression against a JSON file.
json() { node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(eval(process.argv[2]) ?? "")' "$1" "$2"; }

# book <label> <summary> <start> <end> <attendee>  ->  sets STATUS and ID
book() {
    local file="$OUT/book-$1.json"
    STATUS=$(curl -sS --max-time 600 -o "$file" -w '%{http_code}' -X POST "$BASE/calendars/primary/events" \
        -H 'Content-Type: application/json' --data-binary @- <<EOF
{"summary":"$2","start":{"dateTime":"$3","timeZone":"Europe/Berlin"},"end":{"dateTime":"$4","timeZone":"Europe/Berlin"},"attendees":[{"email":"$5","responseStatus":"needsAction"}]}
EOF
    )
    ID=$( [ "$STATUS" = 200 ] && json "$file" 'r.id' || true )
    say "      POST /calendars/primary/events \"$2\" -> HTTP ${STATUS}, id ${ID:-none}"
}

# naive_check <id>: what "fetch it back to confirm" sees. Prints the HTTP status.
naive_check() {
    curl -sS --max-time 600 -o "$OUT/get-$1.json" -w '%{http_code}' "$BASE/calendars/primary/events/$1"
}

# verify_booking <id> <summary> <start>: booked only if the day's listing holds an event with
# this id AND this title AND this start. Prints BOOKED or NOT_BOOKED.
verify_booking() {
    local day="${3%%T*}" file="$OUT/list-$1-$(date +%s%N).json"
    curl -sS --max-time 600 -o "$file" \
        "$BASE/calendars/primary/events?timeMin=${day}T00:00:00Z&timeMax=${day}T23:59:59Z&maxResults=250"
    json "$file" "(r.items||[]).some(e => e.id === '$1' && e.summary === '$2' && e.start && e.start.dateTime === '$3') ? 'BOOKED' : 'NOT_BOOKED'"
}

A_SUM='Tempo launch retro'; A_START='2026-12-07T10:00:00+01:00'; A_END='2026-12-07T10:30:00+01:00'
B_SUM='Acme escalation follow-up'; B_START='2026-12-07T15:00:00+01:00'; B_END='2026-12-07T15:45:00+01:00'

# --- 1. a booking persists (the mock keeps state) ------------------------------------------
say "1. Book A and read it back from the listing"
book A "$A_SUM" "$A_START" "$A_END" marcus.vance@northwind.io
A_ID="$ID"
[ "$STATUS" = 200 ] && [ -n "$A_ID" ] || { fail "booking A was not accepted (HTTP $STATUS)"; exit 1; }
if [ "$(verify_booking "$A_ID" "$A_SUM" "$A_START")" = BOOKED ]; then
    pass "A is in the calendar after a 200: Gym keeps state"
else
    fail "A is not in the calendar right after a 200"
fi

# --- 2. a second booking overwrites the first under --seed ---------------------------------
say "2. Book B (different title, time and attendee) on the same calendar"
book B "$B_SUM" "$B_START" "$B_END" sarah.chen@northwind.io
B_ID="$ID"
[ "$STATUS" = 200 ] || fail "booking B was not accepted (HTTP $STATUS)"
A_NAIVE=$(naive_check "$A_ID")
A_NAIVE_TITLE=$(json "$OUT/get-$A_ID.json" 'r.summary' || true)
A_VERIFIED=$(verify_booking "$A_ID" "$A_SUM" "$A_START")
say "      A's receipt: HTTP 200, id $A_ID"
say "      GET A by id: HTTP $A_NAIVE, title \"$A_NAIVE_TITLE\""
say "      A by listing: $A_VERIFIED"
if [ "$A_ID" = "$B_ID" ] && [ "$A_VERIFIED" = NOT_BOOKED ]; then
    pass "B got A's id and replaced A: a confirmed booking is gone"
else
    fail "expected B to reuse A's id and replace it (A id $A_ID, B id $B_ID, A $A_VERIFIED). Gym's" \
        "booking code is written by a model; if this build does not draw ids from the seed, the overwrite does not occur"
fi
if [ "$A_NAIVE" = 200 ] && [ "$A_VERIFIED" = NOT_BOOKED ]; then
    pass "fetching A by id still returns 200 (another meeting): that check cannot see the loss"
fi

# --- 3. a fabricated id: the naive check confirms it, the listing check does not ----------
say "3. Check an event id nobody created"
FAKE_ID='abcde12345'
FAKE_NAIVE=$(naive_check "$FAKE_ID")
FAKE_VERIFIED=$(verify_booking "$FAKE_ID" "$A_SUM" "$A_START")
say "      GET $FAKE_ID: HTTP $FAKE_NAIVE, title \"$(json "$OUT/get-$FAKE_ID.json" 'r.summary' || true)\""
say "      $FAKE_ID by listing: $FAKE_VERIFIED"
if [ "$FAKE_VERIFIED" = NOT_BOOKED ]; then
    pass "the listing check rejects an id that was never booked"
else
    fail "the listing check accepted an id that was never booked"
fi
if [ "$FAKE_NAIVE" = 200 ]; then
    pass "Gym answers 200 for an id nobody created (it invents the record), so GET-by-id cannot verify a booking"
else
    fail "expected Gym to invent a record for an unknown id (got HTTP $FAKE_NAIVE)"
fi

say ""
if [ "$FAILED" -eq 0 ]; then
    say "All checks passed."
else
    say "${FAILED} check(s) failed."
fi
exit $((FAILED > 0))
