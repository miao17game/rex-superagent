# AGENTS.md

Development rules and architectural constraints for the `rex-superagent` monorepo.

## 1. Repository Layout

This is a `pnpm` monorepo (`Node >= 20`, `pnpm >= 9`, `Python >= 3.7` stdlib only) with five workspace packages:

- `packages/rex-superagent-skill` — Configuration-driven skill (`SKILL.md`), default agent cluster template (`config/agents.default.json`), and zero-dependency Python CLI controller (`scripts/subagent_ctl.py`).
- `packages/rex-superagent-board` — Shared board engine: HTTP/API backend (`src/backend.ts`), Rex Unix-socket RPC client (`src/rex_rpc.ts`), and `ghostty-web` browser UI (`src/web/app.ts`, `web/index.html`, `web/styles.css`).
- `packages/rex-superagent-ui-antigravity` — Self-contained Antigravity Sidecar plugin (`src/main.ts` -> `sidecars/rex_board/main.mjs`, `plugin.json`, `rules/AGENTS.md`).
- `packages/rex-superagent-ui-opencode` — OpenCode Desktop V2 plugin (`src/server.ts`, `src/rpc.ts`, `src/gui/init.ts` -> `dist/{server.js,rpc.js,plugin.toml,init.js}`).
- `packages/rex-superagent-ui-dsh` — DeepSeek Harness Desktop plugin (`src/index.ts`, `src/client.ts`, `src/board-server.ts`, `src/host-integration.ts` -> `dist/`).

Dependency direction: `rex-superagent-board` is the single shared UI/backend source consumed by all three host plugins (`ui-antigravity`, `ui-opencode`, `ui-dsh`). Do not duplicate board logic inside host packages.

## 2. Language & Runtime Constraints

- **TypeScript First (Strict Mode)**:
  - All runtime source code in `rex-superagent-board` and every `rex-superagent-ui-*` package must be written in TypeScript with `"strict": true`, extending the root `tsconfig.base.json`.
  - Avoid `any`; prefer narrow types or `unknown` with explicit guards.
  - Consume generated `.d.ts` declarations from `@bigmogician/rex-superagent-board` instead of duplicating ambient declarations across host packages.
- **Where Plain JavaScript (`.mjs`) Is Permitted**:
  - Zero-build CLI, build, sync, version, and install scripts (`scripts/*.mjs`, `packages/*/scripts/*.mjs`).
  - Direct Node test suites (`packages/*/tests/*.mjs`).
  - Do not add new `.js`/`.mjs` runtime source modules under `src/` or `web/`.
- **Zero-Dependency Runtime Boundaries**:
  - `packages/rex-superagent-skill/scripts/subagent_ctl.py` must rely strictly on the Python 3.7+ standard library.
  - `packages/rex-superagent-ui-antigravity` sidecar must have zero third-party Node runtime dependencies (browser `ghostty-web` assets are copied into `sidecars/rex_board/web/vendor/` during build).
  - `packages/rex-superagent-ui-dsh` client (`src/client.ts`) must keep its DSH `window.__ModuleLoader__.load({ id: '@bigmogician/rex-superagent-ui-dsh', factory(...) })` contract intact and obtain React exclusively via the host module factory.

## 3. Generated Artifacts & `.gitignore`

Never hand-edit or commit generated artifacts. Edit the TypeScript source under `src/` and rebuild with `pnpm build`.

Generated and gitignored outputs include:
- `packages/*/dist/`
- `packages/rex-superagent-board/web/app.js` and `web/vendor/`
- `packages/rex-superagent-ui-antigravity/sidecars/rex_board/{main,backend,rex_rpc}.mjs` and `sidecars/rex_board/web/`
- `packages/rex-superagent-ui-opencode/src/generated/`
- `packages/rex-superagent-ui-dsh/vendor/`

Place scratch logs, handoff briefs, and temporary files strictly inside gitignored `.tmp/`. Never leave untracked temp files in the repository.

## 4. Required Verification Before Completing Work

Before committing or reporting a task complete, run and pass:

```sh
pnpm build
pnpm typecheck
pnpm version:check
pnpm test
```

When modifying build scripts, package exports, or `.gitignore` rules, verify from a clean rebuild (removing generated `dist/`, `vendor/`, and `web/app.js` before running `pnpm build && pnpm typecheck && pnpm test`).

## 5. Local Host Plugin Deployment

Use the root installer to deploy locally (`pnpm install:local` for copy mode, `pnpm install:link` for symlink dev mode; pass `-- --force` to overwrite existing installations):

- **Antigravity**: copied/linked to `~/.gemini/config/plugins/rex-superagent-ui` (directory name must remain `rex-superagent-ui` for `sidecar://rex-superagent-ui/rex_board/`).
- **OpenCode Desktop**: built and copied/linked (`dist/{server.js,rpc.js,plugin.toml,init.js}`) to `~/.config/opencode/plugins/rex-superagent-ui`.
- **DeepSeek Harness Desktop (DSH)**: DSH manages its own profile (`~/.dsh/profiles/<profile>/package.json`). `scripts/install.mjs` only builds `dist/` and syncs `vendor/` inside `packages/rex-superagent-ui-dsh` and must never mutate `~/.dsh/profiles/*`.
- **User Agent Config**: `~/.rex-superagent/agents.json` is user-owned. Never overwrite or delete it unless `--reset-config` is explicitly requested.

## 6. Unified Versioning & Git Tagging Policy

This repository uses a **single unified SemVer** across the root package, skill, board, and all three host UI plugins. Root `package.json` is the single source of truth, synchronized across all 8 manifest files (`scripts/version.mjs`) and injected into the board runtime (`__REX_BOARD_VERSION__` -> `/api/health` and Rex RPC handshake).

Strict rules:
1. **Do not bump the version unless explicitly requested**: Regular feature, fix, refactor, or docs commits must leave the version unchanged.
2. **Never edit individual manifest versions by hand**: Always bump via:
   ```sh
   pnpm version:bump <patch|minor|major|X.Y.Z>
   ```
3. **Every version change must be tagged**: After bumping, rebuilding, testing, and committing the release:
   ```sh
   pnpm build && pnpm typecheck && pnpm test
   git add -A && git commit -m "release: v<X.Y.Z>"
   pnpm version:tag          # creates annotated tag v<X.Y.Z>
   git push origin main --follow-tags
   ```
   (`pnpm version:tag -- --push` can also be used to create and push the tag directly.)
4. `pnpm version:check` runs automatically as part of `pnpm test` and fails if any manifest diverges from root `package.json`.

## 7. Git, Docs & Safety Hygiene

- Use Conventional Commits (`feat`, `fix`, `refactor`, `docs`, `chore`, `release`), with clear scoped messages when touching specific packages (e.g. `feat(ui-dsh): ...`).
- Keep bilingual documentation synchronized (`README.md` / `README.zh-CN.md`, `docs/deployment.md` / `docs/deployment.zh-CN.md`, and per-package READMEs) whenever behavior, CLI flags, env vars, or deployment steps change.
- Respect managed subagent boundaries when using `rex-superagent`: never touch user-owned or manually renamed Rex tabs.
