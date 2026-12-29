/**
 * Shared helpers for the clearly-tagged local shell context blocks that are
 * prepended to user messages sent to the model. Kept dependency-free so both
 * the TUI and the bridge history folder can strip them identically.
 */

const OMITTED_NOTICE_RE = /^\[\d+ earlier local shell outputs omitted\]\n\n/
const ENTRY_HEADER_RE = /^<local-shell-output id="\d+">$/
const ENTRY_END_MARKER = '\n</local-shell-output>'

/**
 * Strip the clearly-tagged shell context prefix from a user message.
 * Only the exact generated prefix (optional omission notice plus tagged
 * entries at the start of the message) is removed, preserving user text.
 */
export function stripShellContextBlocks(text: string): string {
  let rest = text
  let changed = false
  while (rest.length > 0) {
    const omitted = OMITTED_NOTICE_RE.exec(rest)
    if (omitted) {
      rest = rest.slice(omitted[0].length)
      changed = true
      continue
    }
    if (!rest.startsWith('<local-shell-output id="')) break
    const headerEnd = rest.indexOf('\n')
    if (headerEnd < 0) break
    if (!ENTRY_HEADER_RE.test(rest.slice(0, headerEnd))) break
    const endIndex = rest.indexOf(ENTRY_END_MARKER, headerEnd)
    if (endIndex < 0) break
    rest = rest.slice(endIndex + ENTRY_END_MARKER.length)
    changed = true
    if (rest.startsWith('\n\n')) rest = rest.slice(2)
    else if (rest.startsWith('\n')) rest = rest.slice(1)
  }
  return changed ? rest : text
}
