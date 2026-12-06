# AGENTS.md — linkrot-patrol

Repository instructions automatically loaded by `ffimpl` workers before editing code.

## Working Agreements
- Keep changes tightly scoped to the claimed issue.
- Write or update deterministic tests covering edge cases (the factory verification gate runs `npm test` automatically inside Docker after your edits — you do not need to run shell commands).
- Do not modify `.github/workflows/**`, `factory.yml`, or `AGENTS.md`.
- Avoid adding unnecessary third-party dependencies when standard library APIs suffice.
