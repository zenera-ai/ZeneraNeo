#!/usr/bin/env bash
#
# One validation cycle, from a clean state, logged as evidence.
#
#   scripts/validate.sh --name c1 --seed 7
#   scripts/validate.sh --name c2 --seed 21 --unseeded
#   scripts/validate.sh --name c3 --seed 99 --padding 120
#
# Runs, in order, stopping at the first failure:
#   1. clean state      .tmp/ (ledger, Gym world, request logs) removed
#   2. zen check        the project loads with no errors
#   3. typecheck        the repository's tsc over this project
#   4. format           prettier over this project
#   5. test suite       unit, contract, integration, security, regression, agent config
#   6. Gym end to end   the real `zen gym serve` + gateway + host CLIs (scripted model)
#   7. evaluation       the triage baseline on the held-out set
#
# The log goes to docs/evidence/validation/<name>.log.

set -eu
cd "$(dirname "$0")/.."
PROJECT_DIR=$(pwd)
REPO=$(cd ../../.. && pwd)

NAME=""
SEED=7
EXTRA=""
while [ $# -gt 0 ]; do
    case "$1" in
        --name) NAME="$2"; shift ;;
        --seed) SEED="$2"; shift ;;
        --unseeded) EXTRA="$EXTRA DESK_E2E_UNSEEDED=1" ;;
        --padding) EXTRA="$EXTRA DESK_E2E_PADDING=$2"; shift ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done
[ -n "$NAME" ] || { echo "--name is required" >&2; exit 2; }

LOG="docs/evidence/validation/$NAME.log"
mkdir -p "$(dirname "$LOG")"
exec > >(tee "$LOG") 2>&1

step() { echo; echo "== $1  $(date -u '+%Y-%m-%dT%H:%M:%SZ')"; }

echo "validation cycle $NAME: seed $SEED${EXTRA:+, $EXTRA}"
echo "node $(node --version), zen $(node "$REPO/packages/cli/dist/main.js" --version 2>/dev/null || echo '?'), commit $(git -C "$REPO" rev-parse --short HEAD)"

step "1. clean state"
scripts/gym-down.sh || true
rm -rf .tmp
echo "removed .tmp/"

step "2. zen check"
node "$REPO/packages/cli/dist/main.js" check --no-sandbox --json >.tmp-check.json || true
node -e '
const r = JSON.parse(require("fs").readFileSync(".tmp-check.json", "utf8"));
for (const f of r.findings) console.log(`${f.severity.padEnd(7)} ${f.code}  ${f.where}`);
console.log(`ok=${r.ok} errors=${r.findings.filter(f => f.severity === "error").length}`);
process.exit(r.ok ? 0 : 1);'
rm -f .tmp-check.json

step "3. typecheck"
(cd "$REPO" && npx tsc -p tsconfig.json --noEmit) && echo "no type errors"

step "4. format"
(cd "$REPO" && npx prettier --check examples/projects/03-support-triage | tail -1)

step "5. test suite"
(cd "$REPO" && npx vitest run -c examples/projects/03-support-triage/vitest.config.ts)

step "6. Gym end to end"
# shellcheck disable=SC2086
(cd "$REPO" && env DESK_E2E=1 DESK_E2E_SEED="$SEED" $EXTRA npx vitest run -c examples/projects/03-support-triage/vitest.config.ts test/e2e)
echo "Gym requests this run (what the service actually received):"
ls .tmp/gym-requests |
    sed -E 's/^[0-9T-]+Z-//; s/-[0-9a-f]{8}\.md$//; s/_[0-9a-f]{16}$/_{messageId}/; s/events_[a-v0-9]{5,}$/events_{eventId}/' |
    sort | uniq -c

step "7. evaluation (keyword baseline, held-out)"
node eval/run-eval.ts --dataset heldout | sed -n '1,12p'

echo
echo "cycle $NAME passed"
