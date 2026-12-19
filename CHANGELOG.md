# Changelog

All notable changes to `@nocoo/ag` (`ag-cli`) are documented in this file.

## [0.4.3] - 2026-12-19

### Changed
- Migrated formatting, linting, typechecking, and test tooling to Bun `1.5.0` (`bun fmt`, `bun lint`, `bun check`, `bun test`) with `bunfig.toml`, replacing Biome, Vitest, and standalone `typescript` devDependencies with `@types/bun` `1.5.0`.
- Moved Git hooks from `scripts/hooks/` to `.githooks/` (removing the `prepare` script) and upgraded `quality-slots.yml` to `nocoo/base-ci` `v2026.28` (`75d55d9`) native Bun actions (`bun-check`, `bun-lint-fmt`, `bun-test`).
- Enabled `--aot --trim` flags on `bun build --compile` for the `dist/ag-cli` binary.
- Updated `src/infra/agentapi-client.ts` to avoid redundant variable initializers and store the RPC deadline timeout handle on an object, and reformatted imports/tests for Bun `1.5.0`.

## [0.4.2] - 2026-12-18

### Changed
- Bumped `nocoo/base-ci` pin to `v2026.27` (`a8a3184`) and Node.js to `26.15.1` (CVE-2026-143945).
- Updated development Node.js version in `README.md` and `docs/README.en.md` to `26.15.1`.

## [0.4.1] - 2026-12-15

### Fixed
- Stripped all inherited `ANTIGRAVITY_*` session variables (notably `ANTIGRAVITY_SOURCE_METADATA`) from the `agentapi` child environment before injecting `ag-cli`'s own LS address, CSRF token, and target project ID, so calls dispatched from inside Antigravity session terminals no longer fail cross-project checks with `PermissionDenied`.

## [0.4.0] - 2026-12-12

### Added
- `ag-cli search <query...> [--limit <N>] [--include-archived] [--raw] [--json]` full-text search against Antigravity's native `conversations_fts` FTS5 index with safe punctuation escaping, `bm25` ranking, per-conversation deduplication, and 64-bit nanosecond timestamp safety.
- `ag-cli archive <c> [--unarchive] [--json]` backed by `product.v1.ConversationService/UpdateConversation`.
- `ag-cli rm --delete <c>` permanently deleting upstream conversations (managed or unmanaged) via `product.v1.ConversationService/DeleteConversation`.
- `ag-cli ls --source <app|cli>` and `--include-archived` filters backed by sibling `app_data_dir` discovery (`antigravity-cli`) and read-only `annotations/<id>.pbtxt` parsing.
- Detailed per-command `<command> --help` documentation covering all flags and options.
- `ag-cli read --steps` rendering for `CHECKPOINT`, `ERROR_MESSAGE`, step `error`, and `media` attachment URIs.

### Fixed
- Aligned state machine with Antigravity `2.40.0` transcripts: mid-turn tool `ERROR` and transient `ERROR_MESSAGE` steps now recover to `done` once a later stable reply (including closed subagent `finish` tool calls) completes.
- Fixed statusless `ask_question` tool calls (`{ name, args }` without `status`) permanently locking completed turns as `blocked`, and supported `args.ArtifactMetadata` JSON strings for `RequestFeedback: true` detection.
- Fixed `ag-cli kill <name> && ag-cli rm <name>` by preserving `last_name` across `markTerminated` (with automatic schema migration) and allowing `rm` to resolve terminated aliases.
- Excluded companion `*.metadata.json` files from `artifacts` listings and stopped surfacing recovered historical tool errors in `get.latestError`.
- Added an actionable hint when `send --as-user` is rejected outside Antigravity sidecars.

### Changed
- Updated protocol docs (`docs/02`, `docs/03`), `ag-cli schema`, and `ag-cli --skill` for Antigravity `2.40.0`.

## [0.3.1] - 2026-12-05

### Added
- `ag-cli update [--check] [--version <VER>] [--registry <URL>] [--force] [--json]` command to check for and install `@nocoo/ag` updates from npm with semver/prerelease comparison and explicit `--registry` / `NPM_CONFIG_REGISTRY` support.
- `ag-cli --version` (`-v`, `-V`, `version`) printing the installed package version.

## [0.3.0] - 2026-12-05

### Added
- `ag-cli models [--json]` read-only command querying `GetUserStatus` RPC for Antigravity model IDs, labels, remaining quota fractions, and quota reset timestamps.
- `ag-cli ls --managed`, `--project <id|name>` (with offline direct ID fallback), and `--limit <N>` options filtering candidates before reading transcripts.
- `ag-cli send --as-user` and `--model <tier|id>` passthrough to `agentapi send-message` (enforcing mutual exclusion with `--title` and requiring `--as-user` for `--model`).
- `model` field in `ag-cli get` and `ag-cli read --json` payloads derived from the latest `PLANNER_RESPONSE.model` step or managed state fallback.

### Fixed
- Handled `EPIPE` stream errors on `process.stdout` and `process.stderr` with clean exit `0` when downstream pipes (`head`, `jq`, etc.) close early.

### Changed
- Updated protocol docs and built-in `ag-cli --skill` manual examples to Antigravity `2.38.0` model IDs and new CLI flags.

## [0.2.0] - 2026-11-22

### Added
- `ag-cli projects` read-only command to list registered Antigravity projects (`id`, `name`, `folderUris`) in TTY table or JSON output (`--json` / piped).
- `ag-cli run --project <id|name>` option and template frontmatter `project` field to explicitly target a specific Antigravity project.

### Changed
- Aligned `ListProjects`, `ReadProject` (`{ id }`), and `CancelCascadeInvocation` (`{ cascadeId }`) RPC payloads with Antigravity `2.34.0`.
- Added `--` argument separator before positional prompt/message arguments in `agentapi new-conversation` and `agentapi send-message` so leading `-` strings are parsed safely.
- Unwrapped `response.conversationMetadata` in `getConversationMetadata`.
- Added strict ambiguity detection (`ambiguous_target`, exit code `1`) listing candidate project names and IDs when multiple projects share a `--cwd` folder and `--project` is omitted.
- Cleared unbound inherited `ANTIGRAVITY_PROJECT_ID` from child `agentapi` environments while keeping `ANTIGRAVITY_SOURCE_METADATA` intact, and fell back to ambient `ANTIGRAVITY_PROJECT_ID` only when neither `--project` nor `--cwd` is specified.
- Updated `README.md`, `docs/README.en.md`, `AGENTS.md`, `docs/01-overview-and-architecture.md`, and `docs/02-cli-and-protocol.md`.

## [0.1.1] - 2026-11-17

### Fixed
- Aligned `agentapi` CLI invocations (`new-conversation`, `send-message`, `get-conversation-metadata`) to positional arguments and unwrapped nested `response.*` payloads.
- Added Darwin ad-hoc signing (`codesign -s - -f dist/ag-cli`) to the compiled binary build script.
- Migrated CI quality slots to `base-ci` `v2026.15` native mode.

## [0.1.0] - 2026-11-14

### Added
- Initial release of `@nocoo/ag` (`ag-cli`): `run` (`--bg`, `--name`, `--reuse`), `send` (`--wait`, `--if`, `--force`), `wait` (`--children any|all`), `events`, `ls`, `get`, `read` (`--steps`), `label`, `interrupt`, `kill`, `rm` (`--purge-brain`), `templates`, `status`/`doctor`, `schema`, and `--skill`.
