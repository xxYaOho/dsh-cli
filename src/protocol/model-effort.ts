/**
 * Deterministic reasoning-effort resolution shared by Bridge, TUI fallback and MockEngine.
 * Keeps ordering aligned with pi-ai's escalation scale so a target model without the
 * desired level still lands on a legal, predictable level.
 */

import { PI_AI_THINKING_LEVELS } from './shared-types.js'

export const FALLBACK_MODEL_EFFORT = 'low' as const

const CANONICAL_LEVELS: readonly string[] = PI_AI_THINKING_LEVELS

export function isOffLikeEffort(level: string | undefined): boolean {
  return level === 'off' || level === 'none'
}

export function normalizeModelEffort(level: string | undefined): string | undefined {
  if (level === undefined) return undefined
  const trimmed = level.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function levelRank(level: string): number | undefined {
  const normalized = level === 'none' ? 'off' : level
  const index = CANONICAL_LEVELS.indexOf(normalized)
  return index < 0 ? undefined : index
}

/**
 * Clamp a desired effort onto a model's supported levels.
 * - Standard pi-ai levels use canonical escalation order; model lists containing
 *   non-standard ids keep provider-supplied order for opaque fallback.
 * - When no supported level is at or below the desired level, pick the lowest
 *   supported level (first supported option in least-to-greatest provider order).
 * - Unknown desired levels are treated as the `low` fallback.
 * - `off`/`none` are opt-in: they are only chosen when the desired level is
 *   itself `off`/`none`, or when the target has no other supported level.
 */
export function clampModelEffort(desired: string | undefined, supported: readonly string[]): string | undefined {
  const uniqueSupported: string[] = []
  for (const level of supported) {
    const normalized = normalizeModelEffort(level)
    if (normalized !== undefined && !uniqueSupported.includes(normalized)) uniqueSupported.push(normalized)
  }
  if (uniqueSupported.length === 0) return undefined
  const rawDesired = normalizeModelEffort(desired) ?? FALLBACK_MODEL_EFFORT
  const effectiveDesired = levelRank(rawDesired) === undefined ? FALLBACK_MODEL_EFFORT : rawDesired
  const desiredRank = levelRank(effectiveDesired)!
  const allowOffLike = isOffLikeEffort(effectiveDesired)
  const ranked = uniqueSupported.map((id, index) => ({ id, index, rank: levelRank(id) }))
  let pool = ranked
  if (!allowOffLike) {
    const positive = ranked.filter((entry) => !isOffLikeEffort(entry.id))
    if (positive.length > 0) pool = positive
  }
  const exact = pool.find((entry) => entry.id === effectiveDesired)
  if (exact !== undefined) return exact.id
  if (pool.every((entry) => entry.rank !== undefined)) {
    const sorted = [...pool].sort((a, b) => a.rank! - b.rank! || a.index - b.index)
    let chosen: string | undefined
    let chosenRank: number | undefined
    for (const entry of sorted) {
      if (entry.rank! > desiredRank) break
      if (chosenRank === undefined || entry.rank! > chosenRank) {
        chosen = entry.id
        chosenRank = entry.rank
      }
    }
    return chosen ?? sorted[0]!.id
  }
  let best: { id: string; rank: number; index: number } | undefined
  for (const entry of pool) {
    if (entry.rank === undefined || entry.rank > desiredRank) continue
    if (
      best === undefined ||
      entry.rank > best.rank ||
      (entry.rank === best.rank && entry.index < best.index)
    ) {
      best = { id: entry.id, rank: entry.rank, index: entry.index }
    }
  }
  if (best !== undefined) return best.id
  return pool[0]!.id
}

export interface ResolveModelDefaultEffortInput {
  /** Supported effort ids for the target model, least to greatest. */
  supported: readonly string[]
  /** Session-level desired effort; `off`/`none` is ignored so it never spreads across models. */
  desired?: string
}

/**
 * Resolve a model-switch default from the session's global desired effort.
 * A missing or off-like desired effort falls back to `low`, then clamps to the
 * target model's supported levels.
 */
export function resolveModelDefaultEffort(input: ResolveModelDefaultEffortInput): string | undefined {
  if (input.supported.length === 0) return undefined
  const desired = normalizeModelEffort(input.desired)
  const effective = desired !== undefined && !isOffLikeEffort(desired) ? desired : FALLBACK_MODEL_EFFORT
  return clampModelEffort(effective, input.supported)
}
