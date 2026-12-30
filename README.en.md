<div align="center">

<h1>dsh-cli</h1>

<p>A lightweight terminal client for <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a></p>

<p>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-ESM-3178c6?style=flat-square" />
  <img alt="Node" src="https://img.shields.io/badge/Node-%3E%3D24.22.3-339933?style=flat-square" />
<!-- dsh-compat:badge:start -->
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.4.0--rc.1-3377ff?style=flat-square" />
<!-- dsh-compat:badge:end -->
  <img alt="License" src="https://img.shields.io/badge/License-MIT-555555?style=flat-square" />
</p>

<p>
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

</div>

---

If you live in your terminal and want direct access to DeepSeek Harness with a calm, low-noise interface, `dsh-cli` (`dsc`) is built for that workflow. It runs `dsh` in an isolated background POSIX process group while presenting a light/dark-adaptive terminal UI in front—leaving global `cordis.patch.yml` and other profiles untouched, and cleanly reaping project MCP subprocesses on exit.

<p align="center">
  <img src="./images/dsh-cli-launcher.png" alt="dsh-cli launcher preview" width="820" />
</p>

## Signature Design

### Quote & Annotate

When a response is long and you want to comment on multiple excerpts without copying and stitching everything into one message, Quote lets you review the thread like inline code comments. Drag-select or copy any text and press `Ctrl+L` (or `Cmd+L`); the quote is appended to the editor as a `[quote-N]` block with a one-line truncated preview and the cursor lands on its comment line. Use `Ctrl+P` / `Ctrl+N` to pick an assistant paragraph or cycle snippets, add as many quotes as you need, and send once. The model receives a `[quote-map]` block with the original text and source, and `[quote-N]` numbering starts at 1 each turn, continues across steers in the same turn, and resets on the next turn; the transcript collapses originals by default and toggles them with `Ctrl+O`, which also expands draft originals and sources while a draft has quotes. Originals and sources stay in the transcript, and the `Shift+→` sidebar is dedicated to process details. Quoting is unavailable in a `!` shell draft until you send the command or remove the `!` prefix.

### Steering While Running

While the model is running, press `Ctrl+Enter` or `Ctrl+S` to steer the current turn with the editor draft at the next step boundary without interrupting the active tool call; `Enter` queues the message for after the current turn. Terminals without extended key reporting can press `Ctrl+X` then `Ctrl+S` instead. When idle, these act like `Enter`. `dsc` runs in raw mode with terminal flow control disabled; if `Ctrl+S` freezes the screen in an unusual environment, press `Ctrl+Q` to resume.

### Local Shell Commands

Start a message with `!` to run a command locally in the session working directory without sending it to the model. While the draft starts with `!`, the editor switches to a magenta `Shell` frame; delete the prefix or press `Esc` to clear the draft and return to the normal editor. Output streams with status while running, shows the exit code when finished, folds long output with a `/shell` full-screen viewer, and can be interrupted with `Esc` or `Ctrl+C` when no card or overlay owns input focus. Completed commands and output are clearly tagged and added to the context of your next message for follow-up analysis.

---

## Installation

### Prerequisites

- OS: macOS or Linux (Windows is not currently supported)
- `git`
- Node.js `^24.22.3 || >=26.13.1` (`pnpm >= 10` is preferred when present, with automatic `npm` fallback)
<!-- dsh-compat:range:start -->
- `@deepseek-ai/dsh` (compatible range `>=0.4.0-alpha.1 <0.4.1`, recommended baseline `0.4.0-rc.1`)
<!-- dsh-compat:range:end -->
- Modern terminal with Truecolor and DEC Mode 2026 support (Ghostty recommended)

### One-Line Installer (Recommended)

Checks prerequisites, installs the latest stable release tag (`vX.Y.Z`) to `~/.local/share/dsh-cli`, builds, symlinks `~/.local/bin/dsc`, writes shell completion, and prompts before installing or switching `dsh`:

Install or update to the latest stable release
```bash
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash
```

Uninstall `dsh-cli` (keeps `dsh` binary and `~/.dsh` untouched)
```bash
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --uninstall
```

| Flag                                                         | Description                                                    |
|--------------------------------------------------------------|----------------------------------------------------------------|
| `--yes`                                                      | Non-interactive install of missing `dsh`                       |
| `--upgrade-dsh`                                              | Switch incompatible `dsh` to the recommended version           |
| `--skip-dsh`                                                 | Skip `dsh` presence and version checks                         |
| `--dir <path>`<br>`--bin-dir <dir>` | Install directory and `dsc` symlink directory |
| `--ref <tag\|branch>` | Install a specific tag or branch |
| `--nightly` | Install the latest `main` development build; cannot be combined with `--ref` |
| `--proxy <url>` | Proxy URL for downloads; overrides proxy env and system proxy |

> After installation, run `dsc update --nightly` for the latest development build.
> Updates automatically detect `--proxy` / `DSC_PROXY` (legacy alias `DST_PROXY`), `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (any case), and `NO_PROXY`, then the manually configured macOS HTTP/HTTPS system proxy (SOCKS and PAC are not read), falling back to a direct connection when the proxy fails.

> **Directories & side effects**:
> - Before switching global `dsh`, the installer backs up `~/.dsh/storages/workspace.json` (and `schedule.json` if present) under `.compat-backup/`. If you share `~/.dsh` with an older Desktop build, pass `--dsh-home <path>` to isolate data.
> - `dsc` stores its own settings in `$DSH_HOME/config/dsh-cli/settings.json` and manages only `$DSH_HOME/profiles/dsh-cli/`. `~/.dsh/.credentials.yaml` is only modified via DSH credentials service when you explicitly run `dsc login` / `dsc logout` or `dsc setting provider`; global `cordis.patch.yml` and other profiles are never modified.

### Manual Installation

Ideal if you want full control over the install location, prefer reviewing each step, or plan to develop locally:

**1. Install DeepSeek Harness runtime (if not already installed)**

<!-- dsh-compat:install:start -->
```bash
npm install -g @deepseek-ai/dsh@0.4.0-rc.1
dsh --version
```
<!-- dsh-compat:install:end -->

**2. Clone and build `dsh-cli`**

```bash
git clone https://github.com/xxYaOho/dsh-cli.git
cd dsh-cli
pnpm install
pnpm build
```

> Without `pnpm`, run `npm install --no-package-lock && npm run build`.

**3. Expose `dsc` on your `PATH` (choose one)**

```bash
# Option A: global link via pnpm
pnpm link --global .

# Option B: symlink into a directory already on PATH
mkdir -p ~/.local/bin
ln -sf "$(pwd)/bin/dsc.js" ~/.local/bin/dsc
```

### Verify & First Launch

```bash
dsc --version
dsc --help

# Optional: enable Shell Tab completion (the one-line installer sets this up automatically)
dsc completion zsh > ~/.zsh/completions/_dsc

# Optional: sign in or add a custom provider (running `dsc` directly also launches onboarding)
dsc login
dsc setting provider

# Launch in any project directory
dsc
```

---

## Documentation

Detailed guides and references live in [`documents/`](./documents/) (in Chinese):

- [CLI Reference, Settings & Providers](./documents/cli-reference.md) — `dsc login` / `dsc logout` / `dsc setting` / `dsc update`, deterministic provider fallback, `$DSH_HOME/config/dsh-cli/settings.json`, and credential isolation
- [Project & Shared MCP](./documents/mcp.md) — DSH native > `.dsh/mcp.json` > `.agents/mcp*.json` > `.mcp.json` > `~/.agents/mcp*.json` merged discovery, zero-plaintext credential templates, and process-group cleanup
- [Interactive Reference](./documents/interactive.md) — slash commands, running steer, `!` local shell commands, inline quotes & Sidebar, `/mode`, `/plan`, inline skills/files, and header logo customization

Release notes are tracked in [CHANGELOG.md](./CHANGELOG.md).

## Development & Verification

Tasks are managed with `mise` and `pnpm`:

```bash
mise run check              # Static checks + boundary/changelog gates + protocol/bridge/cli/tui tests
mise run check:integration  # Real dsh Bridge smoke suite + full production E2E suite
```

## License

[MIT](./LICENSE)
