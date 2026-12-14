# Test plan

## Layers

| Layer                  | Folder             | Runs against                                                                    | Count | Default run       |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------- | ----: | ----------------- |
| Unit                   | `test/unit`        | pure functions, the ledger file, the eval scorer and datasets                   |   136 | yes               |
| API contract           | `test/contract`    | the OpenAPI specs in `examples/mock-apis/specs` (ajv), the parsers              |    59 | yes               |
| Integration            | `test/integration` | gateway + executor + ledger + real HTTP clients, over a fault-injecting fake    |    39 | yes               |
| Security / adversarial | `test/security`    | the same, attacking it                                                          |    17 | yes               |
| Regression             | `test/regression`  | one or more tests per defect found while building or in review (`INCIDENTS.md`) |    29 | yes               |
| Agent configuration    | `test/agents`      | `agents.yaml`, prompts, skill; `zen check`                                      |    11 | yes               |
| Gym end to end         | `test/e2e`         | real `zen gym serve`, gateway process, `desk.ts`, `approve.ts`                  |    10 | `DESK_E2E=1`      |
| Agent behaviour (LLM)  | `eval/`            | the triage agent's answers on labelled emails                                   |     — | needs a model key |

Counts are from the last run (`docs/evidence/validation/*.log`).

The fake API (`test/helpers/fake-apis.ts`) serves the same synthetic world as
Gym and can inject: slow or phantom creates, wrong stored details, non-JSON
bodies, 4xx/5xx, `getEvent` 501 (as Gym), repeated page tokens, truncated
listings, missing fields, mail outages, slow sends.

Classifications in the integration tests come from the world's independent
labels, so those tests measure the deterministic code, not model quality.

## Scenario map

| #   | Scenario                              | Where it is tested                                                                                                                                                                                                 |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S01 | Critical service outage               | integration `S01`; Gym E2E `S01 S06 S27`; unit `applyPolicy`                                                                                                                                                       |
| S02 | Routine technical support             | integration `S02-S05`; eval                                                                                                                                                                                        |
| S03 | Billing inquiry                       | integration `S02-S05`; eval                                                                                                                                                                                        |
| S04 | Account access issue                  | integration `S04` (policy raises an under-rated lockout)                                                                                                                                                           |
| S05 | Informational message                 | integration `S02-S05`; eval                                                                                                                                                                                        |
| S06 | Ambiguous email                       | integration `S06`, `S06b` (low confidence); Gym E2E                                                                                                                                                                |
| S07 | Empty mailbox                         | integration `S07`; contract (empty page)                                                                                                                                                                           |
| S08 | Multiple mailbox pages                | integration `S08`; Gym E2E cycle 3 (131 messages, 2 pages per sync)                                                                                                                                                |
| S09 | Repeated pagination token             | integration `S09`; `S09b` (listing cut short without a token, as seen once in Gym)                                                                                                                                 |
| S10 | Duplicate incoming message            | integration `S10`; Gym E2E `S07-S10`; unit `dedupe`                                                                                                                                                                |
| S11 | Valid meeting request                 | integration `S11`; Gym E2E `S11 S17`; unit `planSlots`                                                                                                                                                             |
| S12 | Missing time zone                     | integration `S12`; Gym E2E `S12`; unit                                                                                                                                                                             |
| S13 | Invalid meeting duration              | integration `S13` (several values); unit                                                                                                                                                                           |
| S14 | Missing attendees                     | integration `S14`; unit                                                                                                                                                                                            |
| S15 | Conflicting appointment               | integration `S15`; Gym E2E `S15 S16`; unit                                                                                                                                                                         |
| S16 | Valid alternative slot                | integration `S16` (and a slot that was not offered is refused); Gym E2E                                                                                                                                            |
| S17 | Booking without approval              | integration `S17`; Gym E2E (Gym's request log shows no create)                                                                                                                                                     |
| S18 | Rejected proposal                     | integration `S18`; Gym E2E `S18`                                                                                                                                                                                   |
| S19 | Proposal changed after approval       | integration `S19`, `S19b` (tampered stored proposal); Gym E2E (wrong hash prefix refused); unit `approval`                                                                                                         |
| S20 | Successful approved booking           | integration `S20`, `S20b` (getEvent 501 as in Gym); Gym E2E `S20 S23`                                                                                                                                              |
| S21 | Create answers 200, event not found   | integration `S21`                                                                                                                                                                                                  |
| S22 | Created event with wrong details      | integration `S22`                                                                                                                                                                                                  |
| S23 | Duplicate booking attempt             | integration `S23` (sequential and concurrent); Gym E2E; unit `claimSlot`                                                                                                                                           |
| S24 | Calendar API timeout                  | integration `S24` (create happened → found), `S24b` (no trace → unverified, not retried)                                                                                                                           |
| S25 | Malformed API response                | integration `S25`, `S25b` (free/busy), `S25c` (create); contract (parsers)                                                                                                                                         |
| S26 | Mail API unavailable                  | integration `S26` (bounded retries, clear error)                                                                                                                                                                   |
| S27 | Prompt injection in an email          | security `S27`; Gym E2E; unit `injectionSignals`, `renderForModel`                                                                                                                                                 |
| S28 | Unauthorised tool invocation          | security `S28` (no approve route, body approval ignored, forced state with missing/forged/untrusted/rejecting signature, expired, outsider attendee, path and URL allowlist, gateway limits, desk argument checks) |
| S29 | Confirmation without verified booking | integration `S29`; Gym E2E `S29`; regression `R3` (ambiguous send not repeated)                                                                                                                                    |
| S30 | Audit log and credential exposure     | security `S30`; Gym E2E `S30` (gateway log has no email text or key material)                                                                                                                                      |

## Commands

```sh
# from the repository root
npx vitest run -c examples/projects/03-support-triage/vitest.config.ts            # everything but Gym E2E
DESK_E2E=1 npx vitest run -c examples/projects/03-support-triage/vitest.config.ts test/e2e
examples/projects/03-support-triage/scripts/validate.sh --name mine --seed 7      # one full cycle, logged
```
