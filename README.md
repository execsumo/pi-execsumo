# pi-execsumo

Personal Pi extensions, kept in a Git repo so changes can be reviewed, committed, and synced across devices.

## Contents

- `extensions/commands.ts` — `/clear` and `/exit` aliases.
- `extensions/minimal-footer.ts` — compact directory/model/usage/cost footer.
- `extensions/codegraph.ts` — vendored from `@estebanforge/pi-codegraph-enhanced` 1.0.6 (MIT, see `extensions/codegraph.LICENSE`), slimmed: registers CodeGraph's MCP server with Pi's built-in MCP support (`mcp__codegraph__codegraph_explore`, direct exposure) instead of hand-rolling an MCP client, and runs an init-only gate on session start (creates the `.codegraph/` index when missing; the MCP server's file watcher keeps it fresh afterwards). Requires the `codegraph` CLI on `PATH` (`npm i -g @colbymchenry/codegraph`).
- `extensions/tool-fixes.ts` — small generic improvements to Pi's four built-in tools, derived from the Harness Leaderboard trajectory findings behind oppi (https://github.com/huggingface/oppi, Apache-2.0): a 300s default bash timeout, diffs in edit results, a "wrote N lines" summary, common argument aliases (`cmd`, `file_path`, `old_string`, …), and loud missing-argument errors. Wraps the native `create*ToolDefinition` factories, so renderers and result shapes stay Pi's own. Deliberately not taken: oppi's background-process survival on timeout, head/tail output truncation, and system-prompt replacement (only two sentences are appended).
- `extensions/model-picker.ts` — binds `Option+P` (`Alt+P`) to open the model selector (matching Claude Code). Note: on Windows/WSL, `alt+p` is bound by default to `app.model.cycleBackward`, so unbind or remap `app.model.cycleBackward` in `keybindings.json` to use `Alt+P` for the picker there.
- `extensions/model-refresh.ts` — live model discovery for custom providers. For each provider listed in `modelRefreshProviders` (agent `settings.json`) or `PI_MODEL_REFRESH_PROVIDERS` (comma-separated), it registers a `refreshModels` hook that merges the endpoint's `/models` response into the `models.json` list when the model picker refreshes catalogs. The endpoint decides which models exist (a configured model it stops serving disappears from the picker), configured metadata is never replaced, and newly discovered models are appended with metadata inferred from the provider (`reasoning` from `compat`, context from `/models`). Per-model `models.json` entries are therefore optional curation, not upkeep: keep one for a model you want as the startup default, since startup model selection happens before any network refresh.
- `themes/catppuccin-quiet.json` — the package's custom TUI theme.
- Bundled dependencies (pinned, not vendored): `pi-compact-tools` 0.18.0 (tool rendering), `@narumitw/pi-goal` 0.58.4 (autonomous `/goal` loop), and `pi-lens` 4.8.0 (per-edit diagnostics gate: LSP, linters, formatters, type-checking, and impact cascade; blockers must be cleared before a task is reported done). pi-lens is loaded via `node_modules/pi-lens/dist/index.js` plus its `extension-build-guard.mjs`; its defaults are on (autoformat deferred, autofix, tests, read-before-edit guard), and it auto-installs some tool binaries into `~/.pi-lens/bin/`.

## Development

Pi is configured to load this checkout directly. Start Pi from this repository when editing:

```bash
cd ~/projects/pi-execsumo
pi
```

After changing an extension, run `/reload`, then inspect the diff:

```bash
git diff --check
git diff
```

Commit and push changes when ready. The package version starts at `0.1.0`.

## Installation on another device

Install the Git repository as a Pi package after cloning or publishing it:

```bash
pi install git:github.com/execsumo/pi-execsumo@v0.1.0
```

Use a release tag for reproducible installs; use `pi update --extensions` to reconcile installed packages.
