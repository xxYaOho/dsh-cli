/**
 * Session-level desired effort memory and selection-time resolution.
 * Shared by Bridge (authoritative) and MockEngine so preview and switch use one rule.
 *
 * Each session keeps one global desired effort (sticky across model switches) plus
 * the actual effective effort each model landed on, so an explicit off/none stays
 * with the model where it was chosen instead of spreading to other models.
 */

import {
  FALLBACK_MODEL_EFFORT,
  clampModelEffort,
  isOffLikeEffort,
  normalizeModelEffort,
} from './model-effort.js'

export interface CurrentModelSelection {
  provider: string
  model: string
  effort?: string
}

export interface ModelSelectionEffortMemory {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface ResolveModelSelectionEffortInput {
  sessionId: string
  current?: CurrentModelSelection
  target: { provider: string; model: string }
  supported: readonly string[]
}

function modelKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`
}

export class ModelEffortPolicy {
  private readonly desiredBySession = new Map<string, string>()
  private readonly actualBySession = new Map<string, Map<string, string>>()

  /**
   * Record the effort that a session actually landed on. Seeds the session's global
   * desired effort only when it has none yet, so clamped switches and resumes never
   * overwrite the user's sticky desired level.
   */
  rememberSelection(sessionId: string, selection: ModelSelectionEffortMemory): void {
    const effort = normalizeModelEffort(selection.reasoningEffort)
    if (effort === undefined) {
      this.clearActual(sessionId, selection.provider, selection.model)
      return
    }
    if (!this.desiredBySession.has(sessionId)) {
      this.desiredBySession.set(sessionId, effort)
    }
    this.setActual(sessionId, selection.provider, selection.model, effort)
  }

  /** Record an explicit manual effort choice: it becomes the new global desired effort. */
  rememberExplicit(sessionId: string, provider: string, model: string, effort: string | undefined): void {
    const normalized = normalizeModelEffort(effort)
    if (normalized === undefined) return
    this.desiredBySession.set(sessionId, normalized)
    this.setActual(sessionId, provider, model, normalized)
  }

  clearSession(sessionId: string): void {
    this.desiredBySession.delete(sessionId)
    this.actualBySession.delete(sessionId)
  }

  private setActual(sessionId: string, provider: string, model: string, effort: string): void {
    let models = this.actualBySession.get(sessionId)
    if (models === undefined) {
      models = new Map()
      this.actualBySession.set(sessionId, models)
    }
    models.set(modelKey(provider, model), effort)
  }

  private clearActual(sessionId: string, provider: string, model: string): void {
    const models = this.actualBySession.get(sessionId)
    if (models === undefined) return
    models.delete(modelKey(provider, model))
    if (models.size === 0) this.actualBySession.delete(sessionId)
  }

  private actualFor(sessionId: string, provider: string, model: string): string | undefined {
    return normalizeModelEffort(this.actualBySession.get(sessionId)?.get(modelKey(provider, model)))
  }

  resolveSelection(input: ResolveModelSelectionEffortInput): string | undefined {
    const { sessionId, current, target, supported } = input
    if (supported.length === 0) return undefined
    const currentEffort = normalizeModelEffort(current?.effort)
    const sameModel = current !== undefined
      && current.provider === target.provider
      && current.model === target.model
    if (sameModel && currentEffort !== undefined) {
      return clampModelEffort(currentEffort, supported)
    }
    const storedDesired = normalizeModelEffort(this.desiredBySession.get(sessionId))
    const desired = storedDesired ?? currentEffort
    if (desired === undefined) {
      return clampModelEffort(FALLBACK_MODEL_EFFORT, supported)
    }
    if (isOffLikeEffort(desired)) {
      // off/none only returns to a model that actually landed on it.
      const actualTarget = this.actualFor(sessionId, target.provider, target.model)
      if (actualTarget !== undefined && isOffLikeEffort(actualTarget)) {
        return clampModelEffort(desired, supported)
      }
      return clampModelEffort(FALLBACK_MODEL_EFFORT, supported)
    }
    return clampModelEffort(desired, supported)
  }
}
