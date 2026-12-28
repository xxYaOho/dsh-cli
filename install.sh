#!/usr/bin/env bash
# dsh-cli (dsc) installer, updater, and uninstaller.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --yes
#   curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --nightly
#   curl -fsSL https://raw.githubusercontent.com/xxYaOho/dsh-cli/main/install.sh | bash -s -- --uninstall

set -euo pipefail

# ---------------------------------------------------------------------------
# Release & compatibility metadata
# ---------------------------------------------------------------------------
DSC_REPO_URL="${DSC_REPO_URL:-${DST_REPO_URL:-https://github.com/xxYaOho/dsh-cli.git}}"
# Empty by default: resolves to the latest stable release tag (vX.Y.Z), falling back to main.
DSC_REF="${DSC_REF:-${DST_REF:-}}"
DSC_INSTALL_DIR="${DSC_INSTALL_DIR:-${DST_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/dsh-cli}}"
DSC_BIN_DIR="${DSC_BIN_DIR:-${DST_BIN_DIR:-$HOME/.local/bin}}"

DSH_PACKAGE="${DSH_PACKAGE:-@deepseek-ai/dsh}"
DSH_BIN="${DSH_BIN:-dsh}"

# Explicit environment overrides; they take precedence over package.json dshCompat.
ENV_DSH_RECOMMENDED_VERSION="${DSH_RECOMMENDED_VERSION:-}"
ENV_DSH_COMPAT_MIN="${DSH_COMPAT_MIN:-}"
ENV_DSH_COMPAT_MAX_EXCLUSIVE="${DSH_COMPAT_MAX_EXCLUSIVE:-}"
# Filled by load_dsh_compat after the checkout is synced (no hardcoded fallback).
DSH_RECOMMENDED_VERSION=""
DSH_COMPAT_MIN=""
DSH_COMPAT_MAX_EXCLUSIVE=""

NODE_ENGINE_DESC="^24.22.3 || >=26.13.1"

# ---------------------------------------------------------------------------
# CLI flags
# ---------------------------------------------------------------------------
AUTO_YES=0
UPGRADE_DSH=0
SKIP_DSH=0
UNINSTALL=0
NIGHTLY=0
REF_EXPLICIT=0

read_checkout_recommended_version() {
  local pkg="$DSC_INSTALL_DIR/package.json"
  [ -f "$pkg" ] || return 1
  command -v node >/dev/null 2>&1 || return 1
  node -e '
    const fs = require("node:fs");
    try {
      const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const compat = pkg && pkg.dshCompat;
      if (!compat || typeof compat.recommended !== "string") process.exit(1);
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(compat.recommended)) process.exit(1);
      process.stdout.write(compat.recommended);
    } catch {
      process.exit(1);
    }
  ' "$pkg" 2>/dev/null || return 1
}

print_usage() {
  local recommended_display="$ENV_DSH_RECOMMENDED_VERSION"
  if [ -z "$recommended_display" ]; then
    recommended_display="$(read_checkout_recommended_version 2>/dev/null || true)"
  fi
  local upgrade_desc="Switch incompatible dsh to the recommended version"
  if [ -n "$recommended_display" ]; then
    upgrade_desc="Switch incompatible dsh to recommended version ($recommended_display)"
  fi
  cat <<EOF
dsh-cli (dsc) installer & updater

Usage:
  install.sh [options]

Options:
  -y, --yes           Non-interactive mode; auto-confirm installing missing dsh
      --upgrade-dsh   $upgrade_desc
      --skip-dsh      Skip dsh presence and version checks
      --dir <path>    Install/checkout directory (default: $DSC_INSTALL_DIR)
      --bin-dir <dir> Symlink directory for 'dsc' (default: $DSC_BIN_DIR)
      --nightly       Install the latest main branch development build
      --ref <ref>     Git tag or branch to install/update (default: latest release tag, fallback: main)
      --repo <url>    Git repository URL (default: $DSC_REPO_URL)
      --uninstall     Uninstall dsh-cli only (keeps dsh and ~/.dsh untouched)
  -h, --help          Show this help message

Environment overrides:
  DSC_REPO_URL, DSC_REF, DSC_INSTALL_DIR, DSC_BIN_DIR,
  DSH_BIN, DSH_PACKAGE, DSH_RECOMMENDED_VERSION,
  DSH_COMPAT_MIN, DSH_COMPAT_MAX_EXCLUSIVE
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes)
      AUTO_YES=1
      shift
      ;;
    --upgrade-dsh)
      UPGRADE_DSH=1
      shift
      ;;
    --skip-dsh)
      SKIP_DSH=1
      shift
      ;;
    --dir)
      [ $# -ge 2 ] || { printf 'error: --dir requires a value\n' >&2; exit 1; }
      DSC_INSTALL_DIR="$2"
      shift 2
      ;;
    --bin-dir)
      [ $# -ge 2 ] || { printf 'error: --bin-dir requires a value\n' >&2; exit 1; }
      DSC_BIN_DIR="$2"
      shift 2
      ;;
    --nightly)
      if [ "$REF_EXPLICIT" -eq 1 ]; then
        printf 'error: --nightly cannot be combined with --ref\n' >&2
        exit 1
      fi
      NIGHTLY=1
      DSC_REF="main"
      shift
      ;;
    --ref)
      if [ "$NIGHTLY" -eq 1 ]; then
        printf 'error: --nightly cannot be combined with --ref\n' >&2
        exit 1
      fi
      [ $# -ge 2 ] || { printf 'error: --ref requires a value\n' >&2; exit 1; }
      DSC_REF="$2"
      REF_EXPLICIT=1
      shift 2
      ;;
    --repo)
      [ $# -ge 2 ] || { printf 'error: --repo requires a value\n' >&2; exit 1; }
      DSC_REPO_URL="$2"
      shift 2
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      printf 'error: unknown option: %s\n' "$1" >&2
      printf 'Run with --help for usage.\n' >&2
      exit 1
      ;;
  esac
done

# ---------------------------------------------------------------------------
# Logging & interactive helpers
# ---------------------------------------------------------------------------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET=$'\033[0m'
  C_BLUE=$'\033[38;5;33m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_DIM=$'\033[2m'
else
  C_RESET=''
  C_BLUE=''
  C_GREEN=''
  C_YELLOW=''
  C_RED=''
  C_DIM=''
fi

info()  { printf '%s==>%s %s\n' "$C_BLUE" "$C_RESET" "$*"; }
ok()    { printf '%s✓%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn()  { printf '%s!%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
fail()  { printf '%s✗%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

can_prompt_tty() {
  [ "${DSC_NON_INTERACTIVE:-${DST_NON_INTERACTIVE:-0}}" != "1" ] && [ -r /dev/tty ] && [ -w /dev/tty ]
}

# prompt_yn <message> <default: y|n>
prompt_yn() {
  local question="$1"
  local default_ans="${2:-n}"
  local hint="[y/N]"
  if [ "$default_ans" = "y" ]; then
    hint="[Y/n]"
  fi

  if ! can_prompt_tty; then
    [ "$default_ans" = "y" ]
    return $?
  fi

  local answer=""
  printf '%s %s ' "$question" "$hint" >/dev/tty
  IFS= read -r answer </dev/tty || answer=""
  case "$answer" in
    y|Y|yes|YES|Yes) return 0 ;;
    n|N|no|NO|No)    return 1 ;;
    "")              [ "$default_ans" = "y" ]; return $? ;;
    *)               [ "$default_ans" = "y" ]; return $? ;;
  esac
}

remove_legacy_dst_link() {
  local legacy_link="$DSC_BIN_DIR/dst"
  if [ -L "$legacy_link" ]; then
    local target=""
    target="$(readlink "$legacy_link" 2>/dev/null || true)"
    case "$target" in
      "$DSC_INSTALL_DIR"/*|*/dsh-cli/bin/dst.js)
        rm -f "$legacy_link"
        ok "Removed legacy symlink $legacy_link"
        ;;
    esac
  fi
}

remove_shell_completions() {
  local zcomp="${ZDOTDIR:-$HOME}/.zsh/completions/_dsc"
  local bcomp="${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions/dsc"
  local fcomp="${XDG_CONFIG_HOME:-$HOME/.config}/fish/completions/dsc.fish"
  for comp_file in "$zcomp" "$bcomp" "$fcomp"; do
    if [ -f "$comp_file" ] && grep -q 'Generated by dsc completion' "$comp_file" 2>/dev/null; then
      rm -f "$comp_file"
      ok "Removed shell completion $comp_file"
    fi
  done
}

# ---------------------------------------------------------------------------
# Uninstall flow (never touches dsh binary or ~/.dsh)
# ---------------------------------------------------------------------------
do_uninstall() {
  info "Uninstalling dsh-cli (dsc)..."

  local bin_link="$DSC_BIN_DIR/dsc"
  if [ -L "$bin_link" ]; then
    rm -f "$bin_link"
    ok "Removed symlink $bin_link"
  elif [ -e "$bin_link" ]; then
    warn "Skipped $bin_link (exists and is not a symlink)"
  else
    info "No symlink found at $bin_link"
  fi

  remove_legacy_dst_link
  remove_shell_completions

  if [ -d "$DSC_INSTALL_DIR" ]; then
    local is_dsh_cli_dir=0
    if [ -f "$DSC_INSTALL_DIR/package.json" ] && grep -q '"name"[[:space:]]*:[[:space:]]*"dsh-cli"' "$DSC_INSTALL_DIR/package.json" 2>/dev/null; then
      is_dsh_cli_dir=1
    fi
    if [ "$is_dsh_cli_dir" -ne 1 ]; then
      fail "Refusing to remove $DSC_INSTALL_DIR: does not look like a dsh-cli checkout."
    fi
    rm -rf "$DSC_INSTALL_DIR"
    ok "Removed $DSC_INSTALL_DIR"
  else
    info "No installation directory found at $DSC_INSTALL_DIR"
  fi

  ok "dsh-cli uninstalled. Your dsh installation and ~/.dsh configuration were kept untouched."
  exit 0
}

if [ "$UNINSTALL" -eq 1 ]; then
  do_uninstall
fi

# ---------------------------------------------------------------------------
# Prerequisite checks: git & Node.js
# ---------------------------------------------------------------------------
check_git() {
  if ! command -v git >/dev/null 2>&1; then
    fail "git is required but was not found on PATH. Please install git first."
  fi
  ok "git $(git --version | awk '{print $3}')"
}

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    fail "Node.js ($NODE_ENGINE_DESC) is required but was not found on PATH. Install via mise, nvm, or https://nodejs.org/"
  fi

  local node_ver
  node_ver="$(node -v 2>/dev/null || true)"
  if ! node -e '
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(process.version);
    if (!m) process.exit(1);
    const [major, minor, patch] = m.slice(1).map(Number);
    const ok24 = major === 24 && (minor > 22 || (minor === 22 && patch >= 3));
    const ok26 = major === 26 && (minor > 13 || (minor === 13 && patch >= 1));
    const okHigher = major > 26;
    process.exit(ok24 || ok26 || okHigher ? 0 : 1);
  '; then
    fail "Node.js $node_ver does not satisfy $NODE_ENGINE_DESC. Please upgrade Node.js (e.g. 'mise use node@26') and retry."
  fi
  ok "node $node_ver"
}

# ---------------------------------------------------------------------------
# dsh check & compatibility verification
# ---------------------------------------------------------------------------
DSH_ACTION_FAILED=0

# Load dshCompat from the synced checkout as the single metadata source.
# Explicit environment overrides take precedence over package.json.
load_dsh_compat() {
  local pkg="$DSC_INSTALL_DIR/package.json"
  if [ ! -f "$pkg" ]; then
    fail "Missing $pkg; cannot read dshCompat compatibility metadata."
  fi
  local compat_out=""
  compat_out="$(node -e '
    const fs = require("node:fs");
    const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch (err) {
      console.error("cannot parse " + process.argv[1] + ": " + err.message);
      process.exit(1);
    }
    const compat = pkg && pkg.dshCompat;
    if (!compat || typeof compat !== "object" || Array.isArray(compat)) {
      console.error("missing dshCompat object in " + process.argv[1]);
      process.exit(1);
    }
    for (const key of ["min", "maxExclusive", "recommended"]) {
      const value = compat[key];
      if (typeof value !== "string" || !SEMVER.test(value)) {
        console.error("invalid dshCompat." + key + " in " + process.argv[1]);
        process.exit(1);
      }
    }
    process.stdout.write([compat.min, compat.maxExclusive, compat.recommended].join("\n"));
  ' "$pkg" 2>&1)" || fail "Failed to read dshCompat compatibility metadata from $pkg: ${compat_out}"

  local min_str="" max_str="" rec_str=""
  {
    IFS= read -r min_str
    IFS= read -r max_str
    IFS= read -r rec_str
  } <<< "$compat_out"
  if [ -z "$min_str" ] || [ -z "$max_str" ] || [ -z "$rec_str" ]; then
    fail "Incomplete dshCompat compatibility metadata in $pkg."
  fi

  DSH_COMPAT_MIN="${ENV_DSH_COMPAT_MIN:-$min_str}"
  DSH_COMPAT_MAX_EXCLUSIVE="${ENV_DSH_COMPAT_MAX_EXCLUSIVE:-$max_str}"
  DSH_RECOMMENDED_VERSION="${ENV_DSH_RECOMMENDED_VERSION:-$rec_str}"
  if [ -n "$ENV_DSH_COMPAT_MIN" ] || [ -n "$ENV_DSH_COMPAT_MAX_EXCLUSIVE" ] || [ -n "$ENV_DSH_RECOMMENDED_VERSION" ]; then
    info "Using dsh compatibility env overrides: recommended=$DSH_RECOMMENDED_VERSION min=$DSH_COMPAT_MIN maxExclusive=$DSH_COMPAT_MAX_EXCLUSIVE"
  fi
}

DSH_BACKUP_DIR=""
DSH_BACKUP_FILES=""

# Copy shared DSH storage JSON files to a private timestamped backup directory
# before switching the global dsh version. Never modifies or deletes originals
# or existing backups.
backup_dsh_storages() {
  DSH_BACKUP_DIR=""
  DSH_BACKUP_FILES=""
  local dsh_home="${DSH_HOME:-$HOME/.dsh}"
  local storages="$dsh_home/storages"
  local has_files=0
  local f=""
  for f in workspace.json schedule.json; do
    if [ -f "$storages/$f" ]; then
      has_files=1
    fi
  done
  if [ "$has_files" -ne 1 ]; then
    return 0
  fi

  local backup_root="$storages/.compat-backup"
  if ! mkdir -p "$backup_root"; then
    return 1
  fi
  if ! chmod 0700 "$backup_root"; then
    return 1
  fi

  local base_ts=""
  base_ts="$(date +%Y%m%d-%H%M%S 2>/dev/null)" || return 1
  [ -n "$base_ts" ] || return 1
  local ts="$base_ts"
  local seq=1
  local ts_dir=""
  while :; do
    ts_dir="$backup_root/$ts"
    if mkdir -m 0700 "$ts_dir" 2>/dev/null; then
      break
    fi
    if [ -e "$ts_dir" ]; then
      ts="${base_ts}-${seq}"
      seq=$((seq + 1))
      if [ "$seq" -gt 1000 ]; then
        return 1
      fi
    else
      return 1
    fi
  done
  if ! chmod 0700 "$ts_dir"; then
    rm -rf -- "$ts_dir"
    return 1
  fi

  local copied=""
  for f in workspace.json schedule.json; do
    if [ ! -f "$storages/$f" ]; then
      continue
    fi
    local dest="$ts_dir/$f"
    if [ -e "$dest" ]; then
      rm -rf -- "$ts_dir"
      return 1
    fi
    if ! ( umask 077; cp "$storages/$f" "$dest" ) || ! chmod 0600 "$dest"; then
      rm -rf -- "$ts_dir"
      return 1
    fi
    copied="${copied:+$copied }$f"
  done

  DSH_BACKUP_DIR="$ts_dir"
  DSH_BACKUP_FILES="$copied"
  return 0
}

print_dsh_home_compatibility_note() {
  local dsh_home="${DSH_HOME:-$HOME/.dsh}"
  warn "Note: DSH 0.4 migrates $dsh_home/storages/workspace.json to a newer format on first launch."
  warn "If you share this DSH_HOME with Desktop or the official Web client, upgrade it to a 0.4-compatible version, or run dsc with an isolated DSH_HOME / --dsh-home."
}

install_recommended_dsh() {
  if ! command -v npm >/dev/null 2>&1; then
    DSH_ACTION_FAILED=1
    warn "npm was not found on PATH; cannot install ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION} automatically."
    warn "Continuing with dsh-cli installation/update. Install dsh manually later."
    return 0
  fi

  if ! backup_dsh_storages; then
    DSH_ACTION_FAILED=1
    warn "Failed to back up DSH storage files under ${DSH_HOME:-$HOME/.dsh}/storages before switching dsh."
    warn "Skipping automatic install/upgrade of ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION} to avoid an unbacked storage migration."
    warn "Fix the backup error (permissions or disk space) and retry, or install dsh manually after making your own backup."
    return 0
  fi
  if [ -n "$DSH_BACKUP_DIR" ]; then
    info "Backed up DSH storage (${DSH_BACKUP_FILES}) to $DSH_BACKUP_DIR"
  fi

  info "Installing ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION} globally via npm..."
  if ! npm install -g "${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION}"; then
    DSH_ACTION_FAILED=1
    warn "Failed to install/upgrade ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION} via npm."
    warn "Continuing with dsh-cli installation/update so dsc stays up to date."
    if [ -n "$DSH_BACKUP_DIR" ]; then
      warn "Your DSH storage backup is kept at $DSH_BACKUP_DIR"
    fi
    return 0
  fi
  hash -r 2>/dev/null || true
  if ! command -v "$DSH_BIN" >/dev/null 2>&1; then
    warn "Installed ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION}, but '$DSH_BIN' is still not on PATH. Check your npm global bin directory (npm prefix -g)."
  else
    ok "dsh $( "$DSH_BIN" --version 2>/dev/null | head -n 1 || true ) installed"
  fi

  if [ -n "$DSH_BACKUP_DIR" ]; then
    ok "DSH storage backup saved to $DSH_BACKUP_DIR"
    local dsh_home="${DSH_HOME:-$HOME/.dsh}"
    if [ -f "$DSH_BACKUP_DIR/workspace.json" ]; then
      printf '  Restore workspace.json: cp "%s" "%s"\n' "$DSH_BACKUP_DIR/workspace.json" "$dsh_home/storages/workspace.json"
    fi
    if [ -f "$DSH_BACKUP_DIR/schedule.json" ]; then
      printf '  Restore schedule.json: cp "%s" "%s"\n' "$DSH_BACKUP_DIR/schedule.json" "$dsh_home/storages/schedule.json"
    fi
  fi
  print_dsh_home_compatibility_note
}

# Returns:
#   0 -> compatible (DSH_COMPAT_MIN <= ver < DSH_COMPAT_MAX_EXCLUSIVE)
#   1 -> too old (ver < DSH_COMPAT_MIN)
#   2 -> too new (ver >= DSH_COMPAT_MAX_EXCLUSIVE)
#   3 -> unparseable version string
check_dsh_semver_compat() {
  local raw_ver="$1"
  node -e '
    const [raw, minStr, maxStr] = process.argv.slice(1);
    const parse = (input) => {
      const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(input || "");
      if (!m) return null;
      return {
        major: Number(m[1]),
        minor: Number(m[2]),
        patch: Number(m[3]),
        pre: m[4] ? m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
      };
    };
    const cmp = (a, b) => {
      if (a.major !== b.major) return a.major - b.major;
      if (a.minor !== b.minor) return a.minor - b.minor;
      if (a.patch !== b.patch) return a.patch - b.patch;
      if (a.pre.length === 0 && b.pre.length === 0) return 0;
      if (a.pre.length === 0) return 1;
      if (b.pre.length === 0) return -1;
      const len = Math.max(a.pre.length, b.pre.length);
      for (let i = 0; i < len; i++) {
        if (i >= a.pre.length) return -1;
        if (i >= b.pre.length) return 1;
        const x = a.pre[i];
        const y = b.pre[i];
        if (x === y) continue;
        const xNum = typeof x === "number";
        const yNum = typeof y === "number";
        if (xNum && yNum) return x - y;
        if (xNum) return -1;
        if (yNum) return 1;
        return x < y ? -1 : 1;
      }
      return 0;
    };
    const cur = parse(raw);
    const min = parse(minStr);
    const max = parse(maxStr);
    if (!cur || !min || !max) process.exit(3);
    if (cmp(cur, min) < 0) process.exit(1);
    const effectiveMax = max.pre.length === 0 ? { ...max, pre: [0] } : max;
    if (cmp(cur, effectiveMax) >= 0) process.exit(2);
    process.exit(0);
  ' "$raw_ver" "$DSH_COMPAT_MIN" "$DSH_COMPAT_MAX_EXCLUSIVE"
}

check_dsh() {
  if [ "$SKIP_DSH" -eq 1 ]; then
    info "Skipping dsh check (--skip-dsh)"
    return 0
  fi

  if ! command -v "$DSH_BIN" >/dev/null 2>&1; then
    warn "DeepSeek Harness ('$DSH_BIN') was not found on PATH."
    if [ "$AUTO_YES" -eq 1 ]; then
      install_recommended_dsh
      return 0
    fi
    if can_prompt_tty; then
      if prompt_yn "Install ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION} globally via npm?" "y"; then
        install_recommended_dsh
        return 0
      fi
      warn "Continuing without installing dsh. Install later with: npm install -g ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION}"
      return 0
    fi
    warn "Non-interactive shell without --yes: skipping dsh installation."
    warn "Install manually with: npm install -g ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION}"
    return 0
  fi

  local raw_ver=""
  raw_ver="$("$DSH_BIN" --version 2>/dev/null | head -n 1 || true)"
  local compat_rc=0
  check_dsh_semver_compat "$raw_ver" || compat_rc=$?

  if [ "$compat_rc" -eq 0 ]; then
    ok "dsh $raw_ver (compatible with >=$DSH_COMPAT_MIN <$DSH_COMPAT_MAX_EXCLUSIVE)"
  elif [ "$compat_rc" -eq 3 ]; then
    warn "Found dsh ('$raw_ver'), could not parse version; continuing as-is."
  elif [ "$compat_rc" -eq 1 ]; then
    warn "Found dsh $raw_ver, which is older than the supported range (>=$DSH_COMPAT_MIN <$DSH_COMPAT_MAX_EXCLUSIVE) and may lack required interfaces."
    if [ "$UPGRADE_DSH" -eq 1 ]; then
      install_recommended_dsh
    elif can_prompt_tty && [ "$AUTO_YES" -eq 0 ]; then
      if prompt_yn "Upgrade global dsh to recommended ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION}?" "n"; then
        install_recommended_dsh
      else
        info "Keeping existing dsh $raw_ver."
      fi
    else
      info "Keeping existing dsh $raw_ver (pass --upgrade-dsh to upgrade to $DSH_RECOMMENDED_VERSION)."
    fi
  else
    warn "Found dsh $raw_ver, which is newer than the tested range (>=$DSH_COMPAT_MIN <$DSH_COMPAT_MAX_EXCLUSIVE) and may contain breaking changes."
    print_dsh_home_compatibility_note
    if [ "$UPGRADE_DSH" -eq 1 ]; then
      install_recommended_dsh
    elif can_prompt_tty && [ "$AUTO_YES" -eq 0 ]; then
      if prompt_yn "Switch global dsh back to tested ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION}?" "n"; then
        install_recommended_dsh
      else
        info "Keeping newer dsh $raw_ver."
      fi
    else
      info "Keeping newer dsh $raw_ver (pass --upgrade-dsh to switch back to $DSH_RECOMMENDED_VERSION)."
    fi
  fi
}

# ---------------------------------------------------------------------------
# Repository clone / fast-forward update
# ---------------------------------------------------------------------------
read_checkout_version() {
  local dir="$1"
  local pkg_ver=""
  local short_sha=""
  if [ -f "$dir/package.json" ]; then
    pkg_ver="$(node -e 'const fs=require("node:fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version || "unknown");' "$dir/package.json" 2>/dev/null || echo "unknown")"
  fi
  if [ -d "$dir/.git" ]; then
    short_sha="$(git -C "$dir" rev-parse --short HEAD 2>/dev/null || true)"
  fi
  if [ -n "$short_sha" ]; then
    printf '%s (%s)' "$pkg_ver" "$short_sha"
  else
    printf '%s' "$pkg_ver"
  fi
}

PREV_VERSION=""
IS_UPDATE=0
RESOLVED_REF=""

# Resolve latest stable release tag (vX.Y.Z) from remote via git ls-remote.
# Falls back to 'main' when the repository has no stable release tags yet.
resolve_target_ref() {
  if [ -n "$DSC_REF" ]; then
    RESOLVED_REF="$DSC_REF"
    return 0
  fi

  local remote_tags=""
  remote_tags="$(git ls-remote --tags --refs "$DSC_REPO_URL" 2>/dev/null || true)"
  local latest_tag=""
  if [ -n "$remote_tags" ]; then
    latest_tag="$(node -e '
      const lines = (process.argv[1] || "").split(/\r?\n/);
      const versions = [];
      for (const line of lines) {
        const m = /\trefs\/tags\/(v(\d+)\.(\d+)\.(\d+))$/.exec(line.trim());
        if (!m) continue;
        versions.push({
          tag: m[1],
          major: Number(m[2]),
          minor: Number(m[3]),
          patch: Number(m[4]),
        });
      }
      versions.sort((a, b) =>
        b.major - a.major || b.minor - a.minor || b.patch - a.patch
      );
      if (versions.length > 0) process.stdout.write(versions[0].tag);
    ' "$remote_tags" 2>/dev/null || true)"
  fi

  if [ -n "$latest_tag" ]; then
    RESOLVED_REF="$latest_tag"
    info "Resolved latest stable release tag: $RESOLVED_REF (use --nightly for dev)"
  else
    RESOLVED_REF="main"
    info "No stable release tag found in remote; falling back to branch: main"
  fi
}

sync_repository() {
  resolve_target_ref
  local target_ref="$RESOLVED_REF"

  if [ ! -e "$DSC_INSTALL_DIR" ]; then
    info "Cloning dsh-cli ($target_ref) into $DSC_INSTALL_DIR..."
    mkdir -p "$(dirname "$DSC_INSTALL_DIR")"
    git clone --branch "$target_ref" "$DSC_REPO_URL" "$DSC_INSTALL_DIR"
    return 0
  fi

  if [ ! -d "$DSC_INSTALL_DIR" ] || ! git -C "$DSC_INSTALL_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    fail "$DSC_INSTALL_DIR exists but is not a git repository. Move it aside or pass --dir <path>."
  fi

  IS_UPDATE=1
  PREV_VERSION="$(read_checkout_version "$DSC_INSTALL_DIR")"

  local dirty
  dirty="$(git -C "$DSC_INSTALL_DIR" status --porcelain)"
  if [ -n "$dirty" ]; then
    fail "$DSC_INSTALL_DIR has uncommitted local changes. Commit/stash them or remove the directory before updating."
  fi

  info "Updating dsh-cli in $DSC_INSTALL_DIR ($target_ref)..."
  git -C "$DSC_INSTALL_DIR" fetch --tags origin

  if git -C "$DSC_INSTALL_DIR" show-ref --verify --quiet "refs/tags/$target_ref"; then
    git -C "$DSC_INSTALL_DIR" checkout -q --detach "refs/tags/$target_ref"
  elif git -C "$DSC_INSTALL_DIR" show-ref --verify --quiet "refs/remotes/origin/$target_ref"; then
    if git -C "$DSC_INSTALL_DIR" show-ref --verify --quiet "refs/heads/$target_ref"; then
      git -C "$DSC_INSTALL_DIR" checkout -q "$target_ref"
    else
      git -C "$DSC_INSTALL_DIR" checkout -q -B "$target_ref" "origin/$target_ref"
    fi
    if ! git -C "$DSC_INSTALL_DIR" merge --ff-only "origin/$target_ref"; then
      fail "Cannot fast-forward $DSC_INSTALL_DIR to origin/$target_ref (local history diverged)."
    fi
  elif git -C "$DSC_INSTALL_DIR" rev-parse --verify --quiet "$target_ref^{commit}" >/dev/null; then
    git -C "$DSC_INSTALL_DIR" checkout -q --detach "$target_ref"
  else
    fail "Ref '$target_ref' was not found in $DSC_REPO_URL."
  fi
}

# ---------------------------------------------------------------------------
# Dependency install & TypeScript build (pnpm >= 10 preferred, npm fallback)
# ---------------------------------------------------------------------------
install_and_build() {
  local use_pnpm=0
  if command -v pnpm >/dev/null 2>&1; then
    local pnpm_major
    pnpm_major="$(pnpm --version 2>/dev/null | cut -d. -f1 || echo 0)"
    if [ "${pnpm_major:-0}" -ge 10 ] 2>/dev/null; then
      use_pnpm=1
    fi
  fi

  if [ "$use_pnpm" -eq 1 ]; then
    info "Installing dependencies & building with pnpm..."
    (cd "$DSC_INSTALL_DIR" && pnpm install --frozen-lockfile && pnpm run build)
  else
    if ! command -v npm >/dev/null 2>&1; then
      fail "Neither pnpm (>= 10) nor npm was found on PATH."
    fi
    info "Installing dependencies & building with npm (no pnpm found)..."
    # --no-package-lock keeps the checkout clean for future fast-forward updates
    (cd "$DSC_INSTALL_DIR" && npm install --no-package-lock --no-audit --no-fund && npm run build)
  fi
}

# ---------------------------------------------------------------------------
# Symlink, completion & PATH check
# ---------------------------------------------------------------------------
link_binary() {
  local entry="$DSC_INSTALL_DIR/bin/dsc.js"
  if [ ! -f "$entry" ]; then
    fail "Expected entrypoint missing: $entry"
  fi
  chmod +x "$entry"
  mkdir -p "$DSC_BIN_DIR"
  ln -sf "$entry" "$DSC_BIN_DIR/dsc"
  ok "Linked $DSC_BIN_DIR/dsc -> $entry"
  remove_legacy_dst_link
}

install_shell_completion() {
  local shell_name
  shell_name="$(basename "${SHELL:-sh}")"
  local target=""
  case "$shell_name" in
    zsh)
      target="${ZDOTDIR:-$HOME}/.zsh/completions/_dsc"
      ;;
    bash)
      target="${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions/dsc"
      ;;
    fish)
      target="${XDG_CONFIG_HOME:-$HOME/.config}/fish/completions/dsc.fish"
      ;;
    *)
      return 0
      ;;
  esac
  if mkdir -p "$(dirname "$target")" 2>/dev/null && "$DSC_BIN_DIR/dsc" completion "$shell_name" > "$target" 2>/dev/null; then
    ok "Installed $shell_name Tab completion: $target"
    if [ "$shell_name" = "zsh" ]; then
      printf '  %sEnsure ~/.zshrc includes: fpath=(~/.zsh/completions $fpath); autoload -Uz compinit && compinit%s\n' "$C_DIM" "$C_RESET"
    fi
  fi
}

check_path_hint() {
  local norm_bin="${DSC_BIN_DIR%/}"
  case ":${PATH}:" in
    *":${norm_bin}:"*|*":${norm_bin}/:"*)
      return 0
      ;;
  esac

  warn "$DSC_BIN_DIR is not in your PATH."
  local shell_name
  shell_name="$(basename "${SHELL:-sh}")"
  case "$shell_name" in
    zsh)
      printf '  Add to ~/.zshrc:\n    %sexport PATH="%s:$PATH"%s\n' "$C_DIM" "$DSC_BIN_DIR" "$C_RESET"
      ;;
    bash)
      printf '  Add to ~/.bashrc:\n    %sexport PATH="%s:$PATH"%s\n' "$C_DIM" "$DSC_BIN_DIR" "$C_RESET"
      ;;
    fish)
      printf '  Run once:\n    %sfish_add_path %s%s\n' "$C_DIM" "$DSC_BIN_DIR" "$C_RESET"
      ;;
    *)
      printf '  Add to your shell profile:\n    %sexport PATH="%s:$PATH"%s\n' "$C_DIM" "$DSC_BIN_DIR" "$C_RESET"
      ;;
  esac
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
info "Checking prerequisites..."
check_git
check_node

sync_repository
load_dsh_compat

check_dsh
install_and_build
link_binary

NEW_VERSION="$(read_checkout_version "$DSC_INSTALL_DIR")"
VERIFIED_VER="$("$DSC_BIN_DIR/dsc" --version 2>/dev/null || true)"
if [ -z "$VERIFIED_VER" ]; then
  fail "Installation finished, but '$DSC_BIN_DIR/dsc --version' failed to run."
fi

install_shell_completion

if [ "$IS_UPDATE" -eq 1 ]; then
  if [ "$PREV_VERSION" = "$NEW_VERSION" ]; then
    ok "dsh-cli is already up to date: v$NEW_VERSION"
  else
    ok "Updated dsh-cli: v$PREV_VERSION -> v$NEW_VERSION"
  fi
else
  ok "Installed dsh-cli v$NEW_VERSION"
fi

check_path_hint
if [ "$DSH_ACTION_FAILED" -eq 1 ]; then
  warn "Note: dsh-cli succeeded, but installing/upgrading dsh failed. Run manually: npm install -g ${DSH_PACKAGE}@${DSH_RECOMMENDED_VERSION}"
fi
printf '\nRun %sdsc%s to start, or %sdsc update%s anytime to update.\n' "$C_GREEN" "$C_RESET" "$C_GREEN" "$C_RESET"
