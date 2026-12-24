<div align="center">

<h1>dsh-cli</h1>

<p>A lightweight terminal client for <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a></p>

<p>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-ESM-3178c6?style=flat-square" />
  <img alt="Node" src="https://img.shields.io/badge/Node-%3E%3D24.22.3-339933?style=flat-square" />
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.3.0--rc.*-3377ff?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/License-MIT-555555?style=flat-square" />
</p>

<p>
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

</div>

---

If you live in your terminal and want direct access to DeepSeek Harness with a calm, low-noise interface, `dsh-cli` (`dst`) is built for that workflow. It runs `dsh` in an isolated background POSIX process group while presenting a light/dark-adaptive terminal UI in front—leaving global `~/.dsh` untouched and cleanly reaping project MCP subprocesses on exit.

<p align="center">
  <img src="./images/dsh-cli-launcher.png" alt="dsh-cli launcher preview" width="820" />
</p>

## Signature Design

### Quote Mode & Unified Sidebar (Multi-Point Review Workflow)

Long engineering conversations often require commenting on multiple excerpts from a response without manually copy-pasting quotes into a wall of text. `dsh-cli` provides a non-disruptive annotation flow:

- **Inline Quote Mode (`Ctrl+L` / Kitty `Cmd+L`)**: Drag-select any text directly in the main scrollable viewport and press `Ctrl+L` to open the bottom brand-accent Quote Mode box with the selection prefilled (falling back to clipboard or `Ctrl+P` / `Ctrl+N` recent assistant paragraphs when nothing is selected). Pressing `Enter` stashes the annotated quote without interrupting the thread; empty submit or `Esc` exits and restores your main draft.
- **Unified Sidebar (`Shift+→` to open, `Shift+←` or `Esc` to close)**: Hosts tabbed `Quotes` and `Process` views (automatically expanding to full-width overlay below 100 columns), supporting selective checkboxes, inline editing with `Esc` revert, single-step `u` undo for deletions, and explicit send actions (`[send select]` / `[send all]`).
- **Automatic Draft Merging**: Whenever quotes are dispatched, any pending draft in the main input box is cleanly appended below a `---` separator and sent together.

### Phase Folding, `Ctrl+T` Process Inspector & Continuous Surf Wave

- **High-Signal Transcript**: Thinking steps and read-only exploration collapse into a single muted summary line (for example, `Worked for 6s · 2 reads · 1 command`), surfacing only file-edit diff summaries and tool failures on the main screen.
- **On-Demand Process Inspector (`Ctrl+T`)**: Inspect full thinking text, tool arguments, untruncated line-level diffs, and failed/pending calls—with identical fidelity for live turns and `/resume` history.
- **Continuous-Phase Activity Bar**: A 6-cell Braille surf animation with a 3-second hysteresis hold distinguishes thinking, reading, acting, and waiting smoothly without jarring flicker between tool calls.

### DeepSeek OAuth, 4-Protocol Custom Wizard & First-Run Onboarding

- **Binary Provider Model**: Sign in directly with a DeepSeek account via `dst login` (browser OAuth), or configure any custom endpoint via `dst setting provider` across four protocols (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`) with automatic model discovery and masked credential storage.
- **Zero-Friction First Run**: Launching `dst` with no configured provider opens an inline onboarding flow right in place—no manual JSON editing required to get started.

### Zero-Pollution Isolation & Bundled Operations Manual

- **Strict `~/.dsh` Boundary**: Never modifies `~/.dsh/cordis.patch.yml` or writes plaintext secrets; manages `$DSH_HOME/config/dsh-cli/settings.json` and a private `dsh-cli` profile independently.
- **Zero-Plaintext MCP & Process-Group Cleanup**: Merges project and shared `.agents/` MCP configs, compiling `${VAR}` placeholders into `${credential:VAR}` on the fly, and reaps the entire `-pgid` process group on exit or crash.
- **Bundled `dst-manual` Skill**: Ask the agent directly (or invoke `/dst-manual`) whenever you need help configuring providers, OAuth login, MCP servers, or troubleshooting `dst`.

---

## Installation

### Prerequisites

- `git`
- Node.js `^24.22.3 || >=26.13.1` (`pnpm >= 10` is preferred when present, with automatic `npm` fallback)
- `@deepseek-ai/dsh` (compatible range `>=0.3.0-rc.0 <0.4.0`, recommended baseline `0.3.0-rc.4`)
- Modern terminal with Truecolor and DEC Mode 2026 support (Ghostty recommended)

### Option 1: One-Line Installer (Recommended)

Checks prerequisites, clones to `~/.local/share/dsh-cli`, builds, symlinks `~/.local/bin/dst`, and offers to install the recommended `dsh` version if missing:

```bash
# Install or update
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash

# Update anytime via online install.sh (fast-forward)
dst update

# Uninstall dsh-cli only (keeps dsh binary and ~/.dsh untouched)
curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --uninstall
```

Useful flags: `--yes` (non-interactive install of missing `dsh`), `--upgrade-dsh` (switch incompatible `dsh` to recommended version), `--skip-dsh`, `--dir <path>`, `--bin-dir <dir>`, `--ref <branch|tag>`.

### Option 2: Step-by-Step Manual Installation

Ideal if you want full control over the install location, prefer reviewing each step, or plan to develop locally:

**1. Install DeepSeek Harness runtime (if not already installed)**

```bash
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
dsh --version
```

**2. Clone and build `dsh-cli`**

```bash
git clone https://github.com/xxYaOho/dsh-cli.git
cd dsh-cli
pnpm install
pnpm build
```

> Without `pnpm`, run `npm install --no-package-lock && npm run build`.

**3. Expose `dst` on your `PATH` (choose one)**

```bash
# Option A: global link via pnpm
pnpm link --global

# Option B: symlink into a directory already on PATH
mkdir -p ~/.local/bin
ln -sf "$(pwd)/bin/dst.js" ~/.local/bin/dst
```

### Verify & First Launch

```bash
dst --version
dst --help

# Optional: sign in or add a custom provider (running `dst` directly also launches onboarding)
dst login
dst setting provider

# Launch in any project directory
dst
```

---

## Documentation

Detailed guides and references live in [`documents/`](./documents/) (in Chinese):

- [CLI Reference, Settings & Providers](./documents/cli-reference.md) — `dst login` / `dst logout` / `dst setting` / `dst update`, deterministic provider fallback, `$DSH_HOME/config/dsh-cli/settings.json`, and credential isolation
- [Project & Shared MCP](./documents/mcp.md) — DSH native > `.dsh/mcp.json` > `.agents/mcp*.json` > `.mcp.json` > `~/.agents/mcp*.json` merged discovery, zero-plaintext credential templates, and process-group cleanup
- [Interactive Reference](./documents/interactive.md) — slash commands, Quote Mode & Sidebar, `/mode`, `/plan`, inline skills/files, and header logo customization

Release notes are tracked in [CHANGELOG.md](./CHANGELOG.md).

## Development & Verification

Tasks are managed with `mise` and `pnpm`:

```bash
mise run check              # Static checks + boundary/changelog gates + protocol/bridge/cli/tui tests
mise run check:integration  # Real dsh Bridge smoke suite + full production E2E suite
```

## License

[MIT](./LICENSE)
