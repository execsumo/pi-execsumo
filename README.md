# pi-execsumo

Personal Pi extensions, kept in a Git repo so changes can be reviewed, committed, and synced across devices.

## Contents

- `extensions/commands.ts` — `/clear` and `/exit` aliases.
- `extensions/minimal-footer.ts` — compact directory/model/usage/cost footer.
- `extensions/claude-skills.ts` — loads `~/.claude/skills` and, for trusted projects, the working directory's `.claude/skills`.
- `extensions/model-picker.ts` — binds `Option+P` (`Alt+P`) to open the model selector (matching Claude Code). Note: on Windows/WSL, `alt+p` is bound by default to `app.model.cycleBackward`, so unbind or remap `app.model.cycleBackward` in `keybindings.json` to use `Alt+P` for the picker there.
- `themes/catppuccin-quiet.json` — the package's custom TUI theme.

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
