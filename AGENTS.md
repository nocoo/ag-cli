# ag-cli

CLI runtime wrapper for local Antigravity (`@nocoo/ag`, bin `ag-cli` -> `dist/index.js`) dispatching tasks, waiting on events, and collecting structured results.
Docs: [Index](docs/README.md) · [Arch](docs/01-overview-and-architecture.md) · [Protocol](docs/02-cli-and-protocol.md) · [Storage](docs/03-state-and-storage.md) · [Workflows](docs/04-skill-and-workflows.md) · [Plan](docs/05-implementation-plan.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Activate hooks via `git config core.hooksPath .githooks` (`.githooks/pre-commit` and `.githooks/pre-push`); run `bun run build` after edits so symlinked global bins pick up fresh `dist/` artifacts.
- `bun run build` emits `dist/index.js`, copies `src/cli/skill.md` -> `dist/skill.md`, and ad-hoc signs Darwin `dist/ag-cli`; verify via `bun run ci:package`.
- Keep `bun.lock` free of direct `https` URLs (`rg -c '", "https' bun.lock` = 0, enforced by `pre-commit`); rewrite redirect URLs to `""` after installs.

## Invariants

- Contracts in `docs/01`–`05` are locked; update the relevant doc before changing behavior and follow TDD per [docs/05](docs/05-implementation-plan.md).
- `@nocoo/ag` ships `dist/index.js` (`bin.ag-cli`) and `dist/skill.md` (via `import.meta.url`); no CD workflow, release via local `npm publish` only.
- Use Node built-ins only (`node:sqlite` `DatabaseSync`, `node:http` `http.request`) — no native addons or `fetch`, keeping Node and Bun identical.
- Open native DBs read-only via `PRAGMA query_only = ON` ([docs/03](docs/03-state-and-storage.md) §5.3), not `{ readOnly: true }`: Bun fails without `-shm`.
- `conversation_summaries.db` is strictly read-only (`PRAGMA query_only = ON`); `ag-cli` writes only to its own `state.db`.
- Derive conversation state from observed facts only; never regex-guess model prose.
- Isolate tests via `AG_CLI_HOME`, `AG_CLI_CONFIG_DIR`, `AG_CLI_ANTIGRAVITY_DIR`, `AG_CLI_AGENTAPI_BIN` (`tests/helpers/sandbox.ts`); never touch real state.

## Quality Exceptions

Follows `system1-quality` ([quality-slots.yml](.github/workflows/quality-slots.yml)).

- `L2 Runtime`: `N/A` (local macOS CLI wrapper without Worker or platform runtime bindings); all other 11 slots are `enforced` in CI.
- `L1 Unit`: aggregate LCOV gate via `base-ci` `bun-test` (`lcov_gate.ts`): `>= 90%` lines and `>= 90%` functions on `src/**/*.ts` excluding `src/types/**`, `src/index.ts`, `**/*.d.ts`, and `**/*.test.ts` (`bun test --coverage` omits `BRF/BRH` branch metrics; `bun lint` lacks CSS/HTML/`performance/noDelete`/`security/noSecrets`, with secret scanning covered by G1 `gitleaks`).
