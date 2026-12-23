<div align="center">

<h1>dsh-cli</h1>

<p>A lightweight inline terminal client for <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a></p>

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

If you live in your terminal and want direct access to DeepSeek Harness without giving up native terminal ergonomics, `dsh-cli` (`dst`) is built for that workflow. It runs `dsh` in an isolated background process group while keeping a flicker-free inline UI in front—preserving native scrollback and text selection, leaving global `~/.dsh` untouched, and cleanly reaping project MCP subprocesses on exit.

<p align="center">
  <img src="./images/dsh-cli-launcher.png" alt="dsh-cli launcher preview" width="820" />
</p>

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

## Documentation

Detailed guides and references live in [`documents/`](./documents/) (in Chinese):

- [CLI Reference, Settings & Providers](./documents/cli-reference.md) — `dst setting`, `$DSH_HOME/config/dsh-cli/settings.json`, precedence, custom providers, and credential isolation
- [Project & Shared MCP](./documents/mcp.md) — DSH native > `.dsh/mcp.json` > `.agents/mcp*.json` > `.mcp.json` > `~/.agents/mcp*.json` merged discovery, zero-plaintext credential templates, and process-group cleanup
- [Interactive Reference](./documents/interactive.md) — slash commands, DSH agent presets (`/mode`), `/plan`, inline skills/files, and header logo customization

Release notes are tracked in [CHANGELOG.md](./CHANGELOG.md).

## Development & Verification

Tasks are managed with `mise` and `pnpm`:

```bash
mise run check              # Static checks + boundary/changelog gates + protocol/cli/tui tests
mise run check:integration  # Real dsh Bridge smoke suite + full production E2E suite
```

## License

[MIT](./LICENSE)
