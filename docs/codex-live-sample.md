# Live Codex CLI sample run

A real end-to-end run of PyraDesk's `codex-cli` driver against the OpenAI Codex CLI, signed in with a ChatGPT account (no API key). The report below is the unedited `pyradesk run` stdout.

- **Date**: 2026-12-26
- **PyraDesk**: v0.1.1, Windows 11, Node v26
- **Codex CLI**: `codex-cli 0.180.0-alpha.5.1`
- **Blueprint**: [`examples/live-codex-smoke.yaml`](examples/live-codex-smoke.yaml) (5 nodes: apex, one director, three specialists; one node configured as a Human Gate)
- **Result**: exit code `0`, 5/5 nodes approved, about 36 s wall-clock, concurrency 2
- **Token figure**: the "3,790 tokens" in the report is a rough `chars / 4` estimate computed by the driver (`codex exec --output-last-message` does not return real usage). It is not billed usage.

## Reproduce

With `@openai/codex` installed and signed in (`codex login`), `codex` is found on `PATH` and no extra setting is needed:

```bash
node dist/cli.js run docs/examples/live-codex-smoke.yaml --driver codex-cli --concurrency 2 --auto-approve
```

## What this run does and does not show

- Shows: the `codex-cli` driver spawns the real Codex CLI, passes each node prompt over stdin, parses the JSON envelope from `--output-last-message`, and runs a 3-tier single-upward pyramid to completion with 2 workers.
- The Human Gate node (`l2-readme`) was configured, but `--auto-approve` was passed, so it was approved automatically. This run did **not** test the manual pause/approve flow.
- The sample blueprint contains no real repository, so the agents answer "no evidence supplied, NO-GO". The content is not the point; the orchestration is.
- The `openai` driver has not been run against a live endpoint.

## How this particular run was launched

The run used the Codex binary bundled with the Codex desktop app on Windows, called through a local one-line wrapper that appends `-c model_reasoning_effort="low"` to save quota, selected with `PYRADESK_CODEX_BIN`. No `--model` was passed. PyraDesk itself was not modified.

---

# PyraDesk Deliverable Report — Live Codex Smoke Test

- **Run ID**: `run_my4hh88j_e312`
- **Goal**: Decide whether a small open-source CLI tool is ready for its first public release
- **Status**: `completed`
- **Driver / Model**: `codex-cli` / `codex-default`
- **Nodes Approved**: 5 / 5
- **Lateral Messages**: 0 (strictly single-upward)
- **Total Tokens / Cost**: 3,790 tokens / $0.0000 (+ unknown-price models)

## Tier L0

### Release Verdict (`l0-verdict`) — `approved`
- **Headline**: NO-GO: Hold the first public release pending verification
- **Summary**: The CLI is not yet cleared for its first public release. None of the nine readiness checks has been verified. The three principal risks are broken installation or unsafe package contents, undetected functional and compatibility defects, and incomplete onboarding documentation. Proceed only after confirming safe packaging and clean installation across supported platforms, obtaining passing automated test results, and demonstrating that a first-time user can follow the README quickstart successfully. The current verdict reflects missing verification, not confirmed defects.
- **Metrics**: `specialistsMerged=3`, `sourceChecks=9`, `verifiedChecks=0`, `topRisks=3`, `releaseReady=false`
- **Blockers**: Packaging and installation remain unverified. | Passing automated test and compatibility results are unavailable. | README completeness and quickstart reproducibility remain unverified.

## Tier L1

### Release Director (`l1-director`) — `approved`
- **Headline**: First public release: NO-GO pending verification of three critical risks
- **Summary**: Release readiness is unconfirmed. The top risks are packaging and installation failures, insufficient automated test coverage, and incomplete onboarding documentation. All three specialist envelopes provide acceptance criteria, but none supplies evidence that the criteria have passed. Hold the release until verification is complete.
- **Metrics**: `specialistsMerged=3`, `sourceChecks=9`, `topRisks=3`, `verifiedChecks=0`, `releaseReady=false`
- **Blockers**: Packaging and installation checks remain unverified. | Passing automated test and compatibility results have not been supplied. | README completeness and quickstart reproducibility have not been demonstrated.

## Tier L2

### Packaging Check (`l2-packaging`) — `approved`
- **Headline**: CLI installation and packaging readiness
- **Summary**: Verify clean installation, distribution contents, and CLI execution before the first public release.
- **Metrics**: `checks=3`, `verified=0`
- **Blockers**: Release readiness remains unconfirmed until all three checks pass.

### README Check (Human Gate) (`l2-readme`) — `approved`
- **Headline**: Three README requirements for a first public CLI release
- **Summary**: First-time users need to understand what the tool does, how to install it, and how to verify that it works.
- **Metrics**: `requirements=3`

### Test Coverage Check (`l2-tests`) — `approved`
- **Headline**: CLI automated test coverage release checklist
- **Summary**: Verify that automated tests cover core commands, failure scenarios, and supported environments before the first public release.
- **Metrics**: `checks=3`
