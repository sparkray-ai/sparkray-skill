# Changelog

## 0.2.1 — 2026-12-26

### Changed

- Updated polling workflow guidance in `SKILL.md` and `references/api-workflows.md` to use 2 s–20 s progressive backoff with post-clamp jitter, honor `Retry-After` (+0..25% jitter) and `X-SparkRay-Poll-After-Ms`, add `curl` timeouts, and avoid nested retries inside poll loops.

### Fixed

- Preserved HTTP-date colons (`HH:MM:SS`) when parsing `Retry-After` headers in the bash polling snippet on macOS and Linux.

## 0.2.0 — 2026-12-21

### Added

- Library V2, paid prompt enhancement and Anthropic Messages authentication with `x-api-key`.
- Spend rules in `SKILL.md`: a free quote with a positive `amountUsd` and the user's explicit
  approval before every create or retry; `expectedCost` and an `Idempotency-Key` on every create;
  stop and re-quote on a 409 price change; never resubmit after an unclear outcome; `review_pending`
  means keep polling; an unsettled `cost` is a reservation; terminal is not downloadable.
- Copy-paste request blocks for every lifecycle step (connectivity check, schema, quote, create,
  poll, outputs), task history, purge, retry, uploads, downloads, balance and usage. Quote and paid
  create are separate blocks; paid blocks require the approved amount.
- Error table covering both response shapes, mapped to the agent's action (including 429 without
  `Retry-After`).
- Webhook verification reference (`v1=` HMAC-SHA256 over `"<timestamp>.<raw body>"`, previous
  signature header, 300 s tolerance, constant-time compare) with a tested Node.js verifier.
- Installer: `--host agents|claude-code|cursor|cline`, `--dry-run`, readable output, exit codes
  `0` / `1` / `2`, `~` expansion, and a `.sparkray-skill.json` manifest of file hashes.
- Offline drift tests: endpoint allow-list from the contract, forbidden fields and routes, JSON and
  `bash -n` checks of every block, and execution of the quote, create and poll blocks against a
  local stub server.

### Changed

- The default task lifecycle is the unified one: `POST /v1/tasks` (202, top-level `taskId`),
  `GET /v1/tasks/{taskId}`, `GET /v1/tasks`, `DELETE /v1/tasks/{taskId}/content`. The job surface
  is used only where no unified route exists (quote, retry, stream, balance, usage, uploads,
  download URL).
- The Skill is HTTP-first and no longer depends on a particular SDK, CLI or MCP server.
- The installer never overwrites files the user edited or added unless `--force` is given, and
  refuses symbolic links and non-SparkRay directories.
- README leads with an install from source; the package is not on the registry yet.

### Removed

- Quote ID / maximum-charge wording, the third API dialect, persona routes, retention override parameters, and error codes that are not in the public contract.
- The `npx skills add` install instructions, which were not verified for this release.

### Fixed

- The Skill no longer tells the agent to pass a quote object into creation or to show a "maximum
  charge"; a guarded create sends `expectedCost` set to the quoted `amountUsd`.

## 0.1.0 - 2026-12-09

- Initial public release of `@sparkray/skill` (`skills/sparkray`).
- Portable Agent Skill for Claude Code, Codex, Cursor, and Antigravity covering `@sparkray/sdk`, `@sparkray/cli`, and `@sparkray/mcp` (`https://mcp.sparkray.ai`).

## Local workflow update, 2026-12-20

Added Cinema, multi-shot storyboards, Cast references, remote imports and free quote comparisons. Local batches use a combined USD ceiling and a resumable state file. These instructions require matching CLI, SDK and MCP builds.
