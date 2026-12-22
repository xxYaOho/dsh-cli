# dsh-cli (`dst`)

[简体中文](./README.md) | English

A minimalist, flicker-free inline terminal client for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness).

## Features

- **Native Scrollback, Zero Flicker**: Built on `@earendil-works/pi-tui` inline mode with DEC Mode 2026 synchronized output, preserving native terminal scrollback and text selection (recommended on Ghostty).
- **Bottom-Docked Workspace**: Adaptive 6-row header at the top, pinned input editor and single-line status bar at the bottom, inline multi-skill syntax (`/skill-a /skill-b`), zero-`fd` `@files` fuzzy completion, and `bottom-left` picker overlays.
- **Native DSH Primitives**: Supports DSH agent presets (`standard` / `chat` / `ptc` / `minimal`), on-demand `/plan` mode, `/worktree`, `/compact`, approval and multi-question cards, plus `-c` / `-r` session resumption.
- **Zero-Pollution Routing & Project MCP**: Ephemeral CLI/env overrides never modify `~/.dsh`; automatically discovers project-level `.dsh/mcp.json` or `.mcp.json` and compiles `${VAR}` references into DSH `${credential:VAR}` templates with zero plaintext secrets on disk.
- **Clean Process-Group Teardown**: Runs `dsh` in a detached POSIX process group and reclaims `dsh`, same-group stdio MCP child processes, and private temp files on exit or backend crash.

## Quick Start

### Prerequisites

- Node.js `^24.22.3 || >=26.13.1`
- `pnpm >= 10`
- Global `@deepseek-ai/dsh` (`0.3.0-rc.*` tested baseline)
- Modern terminal with Truecolor and DEC Mode 2026 support (Ghostty recommended)

### Install & Run

```bash
git clone git@github.com:xxYaOho/dsh-cli.git
cd dsh-cli
pnpm install
pnpm build

# Expose `dst` on PATH (choose one)
pnpm link --global
# Or symlink into a directory already on PATH:
ln -sf "$(pwd)/bin/dst.js" ~/.local/bin/dst
```

Verify installation and launch in any project directory:

```bash
dst --version
dst --help
dst
```

## Interactive Usage

### Shortcuts & Inline Syntax

- **`Shift+Tab`**: Cycle through standard permission presets (`read-only` -> `workspace-write` -> `auto`)
- **`Shift+Enter`**: Insert a newline in the editor
- **`Esc` / `Ctrl+C`**: Cancel the active turn while running; double `Ctrl+C` within 1.5s while idle to exit cleanly
- **`/skill-a /skill-b your prompt`**: Invoke multiple DSH skills anywhere in a prompt
- **`@path/to/file`**: Fuzzy workspace file completion (ignores Unix paths and email addresses)

### Built-in Slash Commands

| Command | Description |
| --- | --- |
| `/models` | Switch provider and model (validates or adjusts effort for target model) |
| `/effort` | Select a reasoning effort exposed by the current model |
| `/mode` | Switch DSH agent preset (`standard` / `chat` / `ptc` / `minimal`; creates a new session) |
| `/plan` | Toggle Plan mode (supported in `standard` / `ptc`; highlighted in purple in the status bar when active) |
| `/permission` | Switch permission preset (`read-only` / `workspace-write` / `auto` / `danger-full-access`) |
| `/worktree` | List, create, enter, or exit git worktrees |
| `/new` / `/clear` | Start a fresh session (`/new` keeps scrollback, `/clear` clears screen and repaints the header) |
| `/resume` | Pick and restore a previous session |
| `/compact` | Run native DSH context compaction (idle only) |
| `/status` (`/context`) | Inspect active model, mode, context pressure, and runtime capabilities |
| `/mcp` | Inspect MCP server status or run `/mcp restart <name>` |

## CLI Options & Custom Routing

Configuration priority (highest first):

`CLI flags > DSH_CLI_* env > .dsh-cli.json > ~/.config/dsh-cli/prefs.json > DSH default`

Single-run CLI and `DSH_CLI_*` overrides are ephemeral and never overwrite saved preferences. Run `dst --help` for the full option list; common flags include:

| Flag | Env Var | Purpose |
| --- | --- | --- |
| `-c, --continue` | — | Continue the most recent session (falls back to a new session if none exists) |
| `-r, --resume <id>` | — | Resume a specific session by ID |
| `--provider <id>` | `DSH_CLI_PROVIDER` | Provider ID for this run |
| `-m, --model <id>` | `DSH_CLI_MODEL` | Model ID for this run |
| `-e, --effort <level>` | `DSH_CLI_EFFORT` | Reasoning effort for this run |
| `--permission <preset>` / `--auto` | `DSH_CLI_PERMISSION` | Initial permission preset |
| `--worktree [name]` | — | Enter an existing or create a new git worktree on startup |
| `--cwd <dir>` | — | Working directory and project MCP discovery root |
| `--base-url <url>` / `--api-key-env <NAME>` | `DSH_CLI_BASE_URL` / `DSH_CLI_API_KEY_ENV` | Connect a custom OpenAI-compatible / `pi-ai` route (zero plaintext key on disk) |
| `--models <csv>` / `--reasoning-efforts <csv>` / `--no-reasoning` | `DSH_CLI_MODELS` / `DSH_CLI_REASONING_EFFORTS` | Declare extra models and supported reasoning levels for custom routes |
| `--env-credentials` | `DSH_CLI_ENV_CREDENTIALS=1` | Resolve credentials from process env instead of `~/.dsh/.credentials.yaml` |

### Custom Provider Example

```bash
CUSTOM_API_KEY="sk-..." dst \
  --provider custom-openai \
  -m my-model \
  -e high \
  --reasoning-efforts low,high \
  --api-key-env CUSTOM_API_KEY \
  --base-url https://api.example.com/v1
```

## Project-Level MCP

`dst` walks up from `--cwd` to the nearest `.git` root and loads `.dsh/mcp.json` or `.mcp.json` (in that priority order):

```json
{
  "mcpServers": {
    "local-tool": {
      "command": "node",
      "args": ["scripts/mcp.mjs"],
      "env": {
        "API_TOKEN": "${MY_MCP_TOKEN}"
      }
    }
  }
}
```

`${VAR}`, `$VAR`, and `envRefs` entries are compiled into DSH `${credential:VAR}` references so secrets never touch disk. Pass `--env-credentials` when process environment variables should take precedence over same-named entries in `~/.dsh/.credentials.yaml`.

## Development & Verification

Tasks are managed with `mise` and `pnpm`:

```bash
mise run check              # Static checks + boundary/changelog gates + protocol/cli/tui tests
mise run check:integration  # Real dsh Bridge smoke suite + full production E2E suite
```

To customize the header pixel logo, edit `DEFAULT_LOGO_MATRIX` in `src/tui/banner.ts`. Release notes are tracked in [CHANGELOG.md](./CHANGELOG.md).

## License

[MIT](./LICENSE)
