# Security

What is protected, how, how it is tested, and — as important — what is not.
This is an example project run against a mock. Nothing here has been
penetration-tested or reviewed for production use, and it should not be
described as production-grade.

## Threats and controls

| Threat                                                     | Control                                                                                                                                                                                                           | Test                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| An email instructs the AI (indirect prompt injection)      | Email text is fenced and fence-breaking text defused; pattern scan escalates the message, removes scheduling, and reclassifies a "meeting" as `unknown`; agents have no tools that could act on it                | `S27` (security, unit, Gym E2E)                            |
| An email or agent claims approval                          | Approval is an Ed25519 signature over the exact proposal hash, by a key in `operators.json`, checked in code on every write; no approve route exists; request bodies cannot carry an approval                     | `S28` (forced state, forged, untrusted, rejected, expired) |
| Approval reused for a different booking                    | The hash covers start, end, summary, attendees (as a set), confirmation flag, operation; any change → `proposal_changed`                                                                                          | `S19`, `S19b`, unit `approval`                             |
| Operator approves something other than what they read      | `approve` needs the first ≥12 hex of the hash `show` printed                                                                                                                                                      | E2E `S19`                                                  |
| Agent books or sends without approval                      | Ledger allows `booking_attempted` only from `approved`; executor checks the signature again; confirmations need `verified` + approved flag                                                                        | `S17`, `S29`, mutation run (see below)                     |
| Unauthorised attendees (data exfiltration via invitations) | Only internal domain, the requester, or the requester's domain; others become a question for a person; ≤ 8 attendees                                                                                              | unit `scheduling`, `S28`                                   |
| Arbitrary resource access through parameters               | Path segments restricted to `[A-Za-z0-9@._~+-]{1,256}`; base URL allowlist; operation ids `op_<16 hex>`; desk client accepts relative `.json` paths that resolve, symlinks included, inside its working directory | `S28`                                                      |
| Gateway abuse                                              | 256 KB body limit, JSON only (415), fixed routes, clamped page/item limits, 200 classifications per call                                                                                                          | `S28`                                                      |
| Credentials leak through the sandbox                       | `keys: false`; the sandbox has no model key, no operator key, and the gateway holds none either; `env` forwards `DESK_GATEWAY_URL` only                                                                           | agent config tests                                         |
| Credentials or personal data in logs / repository          | Logs carry method, path, status, timing; the audit trail carries ids and counts, no email text; `.keys/`, `.env`, `.tmp/` git-ignored; repository pre-commit secret scan                                          | `S30`                                                      |
| Runaway calls                                              | Per-request timeout; ≤ 2 read retries with backoff; no write retries; page/item caps; repeated-token stop                                                                                                         | `S09`, `S26`                                               |
| Gym exposed to the sandbox                                 | Gym binds 127.0.0.1; only the gateway calls it                                                                                                                                                                    | by configuration                                           |

### The mutation run

To check that the approval tests test the approval code (and not only the
state machine around it), the executor's state and signature checks were
disabled by hand and the suite re-run. Only one integration test failed,
because the ledger's transition table still refused the booking — defence in
depth working, but it meant the signature check itself was not isolated by a
test. The security tests now force an operation into `approved` with a
missing, forged, untrusted or rejecting signature and assert the executor
refuses each (`S28`). The change was reverted; this was a one-off manual
check, not an automated mutation-testing setup.

## Limits — read these

- **Injection detection is a pattern list.** It catches the obvious phrasings
  in the tests and will miss paraphrases. It is not what keeps the system
  safe; what does is that the agents reading email cannot act, and the one
  that can act cannot approve. A clever email can still mislead a
  classification or a meeting extraction. Policy and validation narrow what
  that can lead to, and an operator sees every booking first.
- **The operator's private key is a file** (`.keys/<name>.key`, mode 0600).
  Anyone who can read it can approve. A production system would use an HSM,
  an SSO-backed approval service, or at least an OS keychain, and would log
  approvals to an append-only store.
- **The gateway has no authentication of its callers.** Anything that can
  reach its port can call it — which is why it binds 127.0.0.1 by default.
  Binding it wider for a rootless-podman sandbox (`--host 0.0.0.0`) exposes it
  to the local network; do that only on a trusted machine, or put it behind a
  firewall rule for the podman bridge.
- **The ledger is a local SQLite file.** Someone with write access to it can
  change state. Approvals are still checked against signatures, so editing a
  state to `approved` does not book (tested), but the audit trail itself is
  not tamper-evident.
- **Email content is sent to the model provider** when agents run. Whether
  that is acceptable is a customer decision (see the discovery questions).
- **The sandbox network is `bridge`**, because the client must reach the
  gateway on the host. The container has no credentials, so there is
  nothing to exfiltrate except what the agent can already read — the emails
  it was handed. `network: none` with a socket mount would be tighter, and
  was not attempted.
- **Not verified here**: running the agents in the Zenera sandbox (podman
  could not pull the sandbox image in this environment; see the README).
