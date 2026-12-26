# Live Codex CLI sample run

A real end-to-end run of PyraDesk's `codex-cli` driver against the OpenAI Codex CLI (signed in with a ChatGPT account, no API key). The report below is the unedited `pyradesk run` stdout.

- **Date**: 2026-12-26
- **PyraDesk**: v0.1.1 (`5edb155`), Windows 11, Node v26
- **Codex CLI**: `codex-cli 0.180.0-alpha.5.1` (bundled with the Codex desktop app)
- **Blueprint**: [`examples/live-codex-smoke.yaml`](examples/live-codex-smoke.yaml) (5 nodes, 3 tiers, 1 Human Gate)
- **Result**: exit code `0`, 5/5 nodes approved, about 26 s wall-clock, 3,229 tokens

```powershell
$env:PYRADESK_CODEX_BIN = 'codex-low.cmd'   # wrapper, see below
node dist/cli.js run docs/examples/live-codex-smoke.yaml --driver codex-cli --concurrency 2 --auto-approve
```

`codex-low.cmd` is a one-line wrapper that calls `codex.exe %* -c model_reasoning_effort="low"`. It only lowers the reasoning effort to save quota; PyraDesk itself was not modified. No `--model` was passed, so the Codex default model from the local Codex config was used.

Note on content: the sample blueprint supplies no real repository, so the agents correctly answer "no evidence supplied, NO-GO". The point of the sample is the orchestration (single-upward envelopes, Human Gate, concurrency 2), not the verdict.

---
# PyraDesk Deliverable Report — Live Codex Smoke Test

- **Run ID**: `run_my4h53ll_13f5`
- **Goal**: Decide whether a small open-source CLI tool is ready for its first public release
- **Status**: `completed`
- **Driver / Model**: `codex-cli` / `codex-default`
- **Nodes Approved**: 5 / 5
- **Lateral Messages**: 0 (strictly single-upward)
- **Total Tokens / Cost**: 3,229 tokens / $0.0000 (+ unknown-price models)

## Tier L0

### Release Verdict (`l0-verdict`) — `approved`
- **Headline**: NO-GO: Defer the first public release pending verification
- **Summary**: Defer the first public release. None of the six quality and documentation checks have been verified. Before release, confirm automated tests cover command behavior, options, error handling, and exit codes, and demonstrate that the packaged CLI installs and runs across supported environments. Validate the README’s installation instructions in a clean environment and confirm that a copyable quick-start example produces the expected output. Reconsider release once both tracks provide passing evidence.
- **Metrics**: `qualityRisks=2`, `documentationGaps=2`, `totalChecks=6`, `verifiedChecks=0`, `childrenMerged=2`
- **Blockers**: Automated test and cross-platform CI evidence is missing. | No README or documentation validation evidence was supplied.

## Tier L1

### Docs Track (Human Gate) (`l1-docs`) — `approved`
- **Headline**: Top two documentation gaps: installation and first-run guidance
- **Summary**: Release readiness remains unverified because the evidence provides a checklist but no actual README. Prioritize reproducible installation instructions and a working quick-start example that demonstrates the CLI’s purpose. Both should be validated before public release.
- **Metrics**: `doc_gaps=2`, `checklist_items=3`, `verified_items=0`
- **Blockers**: No README or documentation validation evidence was supplied to confirm release readiness.

### Quality Track (`l1-quality`) — `approved`
- **Headline**: Top 2 CLI release quality risks
- **Summary**: Release readiness remains unverified. The two primary risks are incorrect command behavior or error handling, and packaged CLI failures across supported environments. Automated test results and CI evidence are needed before confirming readiness.
- **Metrics**: `qualityRisks=2`, `checksReviewed=3`, `verifiedChecks=0`

## Tier L2

### README Check (`l2-readme`) — `approved`
- **Headline**: Three README essentials for a first public CLI release
- **Summary**: First-time users should understand the tool’s purpose, install it successfully, and run a working example without additional guidance.
- **Metrics**: `checklist_items=3`

### Test Coverage Check (`l2-tests`) — `approved`
- **Headline**: CLI release readiness: automated test coverage
- **Summary**: Verify core command behavior, error handling, and end-to-end execution before the first public release.
- **Metrics**: `checks=3`

