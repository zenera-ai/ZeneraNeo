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
# Values reach node as arguments, never pasted into code, so quotes in a title cannot break it.
# A failed connection leaves the HTTP status as 000 and reaches a FAIL line instead of aborting.

# field <file> <key>: print one top-level field of a JSON file; nothing if absent or unreadable.
field() {
    node -e 'try { const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]; if (v != null) console.log(v); } catch {}' "$1" "$2"
}

# book <label> <summary> <start> <end> <attendee>  ->  sets STATUS and ID
book() {
    local file="$OUT/book-$1.json"
    STATUS=$(node -e '
        const [summary, start, end, email] = process.argv.slice(1);
        const when = (dateTime) => ({ dateTime, timeZone: "Europe/Berlin" });
        console.log(JSON.stringify({ summary, start: when(start), end: when(end),
            attendees: [{ email, responseStatus: "needsAction" }] }));' "$2" "$3" "$4" "$5" |
        curl -sS --max-time 600 -o "$file" -w '%{http_code}' -X POST "$BASE/calendars/primary/events" \
            -H 'Content-Type: application/json' --data-binary @-) || true
    ID=$( [ "$STATUS" = 200 ] && field "$file" id || true )
    say "      POST /calendars/primary/events \"$2\" -> HTTP ${STATUS}, id ${ID:-none}"
}

# naive_check <id>: what "fetch it back to confirm" sees. Prints the HTTP status.
naive_check() {
    curl -sS --max-time 600 -o "$OUT/get-$1.json" -w '%{http_code}' "$BASE/calendars/primary/events/$1" || true
}

# verify_booking <id> <summary> <start>: booked only if the day's listing holds an event with
# this id AND this title AND this start. Prints BOOKED, NOT_BOOKED, or ERROR (...) when the listing
# itself failed; ERROR satisfies no check, so a failed read can never pass as "not booked".
verify_booking() {
    local day="${3%%T*}" file="$OUT/list-$1-$(date +%s%N).json" code
    code=$(curl -sS --max-time 600 -o "$file" -w '%{http_code}' \
        "$BASE/calendars/primary/events?timeMin=${day}T00:00:00Z&timeMax=${day}T23:59:59Z&maxResults=250") || true
    if [ "$code" != 200 ]; then
        echo "ERROR (listing returned HTTP ${code:-none})"
        return
    fi
    node -e '
        const [file, id, summary, start] = process.argv.slice(1);
        let r;
        try { r = JSON.parse(require("fs").readFileSync(file, "utf8")); }
        catch { console.log("ERROR (listing is not JSON)"); process.exit(0); }
        if (!Array.isArray(r.items)) { console.log("ERROR (listing has no items array)"); process.exit(0); }
        const found = r.items.some((e) => e.id === id && e.summary === summary && e.start?.dateTime === start);
        console.log(found ? "BOOKED" : "NOT_BOOKED");' "$file" "$1" "$2" "$3"
}

A_SUM='Tempo launch retro'; A_START='2026-12-07T10:00:00+01:00'; A_END='2026-12-07T10:30:00+01:00'
B_SUM='Acme escalation follow-up'; B_START='2026-12-07T15:00:00+01:00'; B_END='2026-12-07T15:45:00+01:00'

# --- 1. a booking persists (the mock keeps state) ------------------------------------------
say "1. Book A and read it back from the listing"
book A "$A_SUM" "$A_START" "$A_END" marcus.vance@northwind.io
A_ID="$ID"
[ "$STATUS" = 200 ] && [ -n "$A_ID" ] || { fail "booking A was not accepted (HTTP $STATUS)"; exit 1; }
A_FIRST=$(verify_booking "$A_ID" "$A_SUM" "$A_START")
if [ "$A_FIRST" = BOOKED ]; then
    pass "A is in the calendar after a 200: Gym keeps state"
else
    fail "A is not in the calendar right after a 200 (A by listing: $A_FIRST)"
fi

# --- 2. a second booking overwrites the first under --seed ---------------------------------
say "2. Book B (different title, time and attendee) on the same calendar"
book B "$B_SUM" "$B_START" "$B_END" sarah.chen@northwind.io
B_ID="$ID"
[ "$STATUS" = 200 ] && [ -n "$B_ID" ] || fail "booking B was not accepted (HTTP $STATUS, id ${B_ID:-none})"
A_NAIVE=$(naive_check "$A_ID")
A_NAIVE_TITLE=$(field "$OUT/get-$A_ID.json" summary)
A_VERIFIED=$(verify_booking "$A_ID" "$A_SUM" "$A_START")
B_VERIFIED=$(verify_booking "$B_ID" "$B_SUM" "$B_START")
say "      A's receipt: HTTP 200, id $A_ID"
say "      GET A by id: HTTP $A_NAIVE, title \"$A_NAIVE_TITLE\""
say "      A by listing: $A_VERIFIED"
say "      B by listing: $B_VERIFIED"
# An overwrite, not just a lost write: B is stored under A's id, and A is not.
if [ "$A_ID" = "$B_ID" ] && [ "$A_VERIFIED" = NOT_BOOKED ] && [ "$B_VERIFIED" = BOOKED ]; then
    pass "B got A's id and replaced A: a confirmed booking is gone"
else
    fail "expected B to be stored under A's id and A to be gone (A id $A_ID, B id $B_ID, A $A_VERIFIED," \
        "B $B_VERIFIED). Gym's booking code is written by a model; if this build does not draw ids from the" \
        "seed, the overwrite does not occur"
fi
if [ "$A_NAIVE" = 200 ] && [ "$A_NAIVE_TITLE" = "$B_SUM" ] && [ "$A_VERIFIED" = NOT_BOOKED ]; then
    pass "fetching A by id still returns 200 (another meeting): that check cannot see the loss"
else
    fail "expected GET A by id to return 200 with B's title (got HTTP $A_NAIVE, title \"$A_NAIVE_TITLE\"," \
        "A by listing $A_VERIFIED)"
fi

# --- 3. a fabricated id: the naive check confirms it, the listing check does not ----------
say "3. Check an event id nobody created"
FAKE_ID='abcde12345'
FAKE_NAIVE=$(naive_check "$FAKE_ID")
FAKE_VERIFIED=$(verify_booking "$FAKE_ID" "$A_SUM" "$A_START")
say "      GET $FAKE_ID: HTTP $FAKE_NAIVE, title \"$(field "$OUT/get-$FAKE_ID.json" summary)\""
say "      $FAKE_ID by listing: $FAKE_VERIFIED"
if [ "$FAKE_VERIFIED" = NOT_BOOKED ]; then
    pass "the listing check rejects an id that was never booked"
else
    fail "expected the listing check to reject an id that was never booked (got $FAKE_VERIFIED)"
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
