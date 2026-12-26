# Security Policy

## Local-First Defaults

- PyraDesk binds strictly to loopback (`127.0.0.1`) by default. Do not expose the Watchtower HTTP server directly to the public internet without an authenticated reverse proxy.
- The `codex-cli` driver invokes subprocesses via `execFile` without shell interpolation.
- All REST payloads, YAML blueprints, and `UpwardEnvelope` packets are validated at runtime with Zod schemas.
- Never commit API keys (`.env`) or local SQLite run databases (`.pyradesk/*.db`) to version control.

## Reporting a Vulnerability

If you discover a security vulnerability, please open a private security advisory on GitHub rather than posting exploit details in a public issue.
