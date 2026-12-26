# Contributing to PyraDesk

Thank you for contributing to PyraDesk!

## Core Architectural Invariants (Do Not Break)

Before opening a PR, make sure all changes preserve PyraDesk's three non-negotiable guarantees:

1. **Strict Single-Upward Topology**: Every blueprint must be a single-root acyclic tree (`parentId: null` on exactly one L0 apex node). No lateral edges or multi-parent DAGs.
2. **Zero Lateral Crosstalk**: Sibling and cousin nodes must never read each other's prompts, state, or outputs (`lateral_messages === 0`). Parents may only consume validated `UpwardEnvelope` payloads from direct children.
3. **Surgical Re-run Isolation**: Re-running or rejecting node `X` may only reset `X` and its upward ancestors (`parent -> ... -> L0`), leaving completed sibling branches untouched.

## Local Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

Run the interactive Watchtower demo locally:

```bash
npm run demo
# Open http://127.0.0.1:3847
```

## Blueprint Contributions

New vertical blueprints (e.g. hardware sourcing, SaaS launch, compliance review, security audits) are especially welcome! Add a `.yaml` file under `blueprints/`, validate it with `npm test`, and include a clear bilingual or English `defaultGoal` and at least one realistic `gate: true` review checkpoint.
