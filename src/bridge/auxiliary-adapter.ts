import { isDeepStrictEqual } from 'node:util'
import type { AuxiliaryRowConfig } from '../protocol/shared-types.js'
import type {
  RuntimeApplyAuxiliaryParams,
  RuntimeApplyAuxiliaryResult,
} from '../protocol/types.js'
import type { DshContext, DshLoaderEntry } from './dsh-types.js'

// DSH 0.4 cosmokit cross-copy volatile protocol; writing refs + fiber.rawConfig avoids Include commit disk writes.
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
const PATH_KEY_SEPARATOR = String.fromCharCode(0)

const EXPECTED_PLUGIN_BY_ID: Readonly<Record<string, string>> = {
  'auxiliary-model': '@deepseek-ai/dsh-auxiliary-model',
  'auxiliary-model-session-title': '@deepseek-ai/dsh-auxiliary-model/slot',
  'auxiliary-model-timeline-report': '@deepseek-ai/dsh-auxiliary-model/slot',
  'auxiliary-model-translation': '@deepseek-ai/dsh-auxiliary-model/slot',
  'auxiliary-model-auto-review': '@deepseek-ai/dsh-auxiliary-model/slot',
}

interface VolatileRef {
  get(): unknown
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isVolatileRef(value: unknown): value is VolatileRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { get?: unknown }).get === 'function' &&
    VOLATILE_WRITE in value &&
    typeof (value as Record<symbol, unknown>)[VOLATILE_WRITE] === 'function'
  )
}

function collectVolatileRefs(value: unknown): Map<string, VolatileRef> {
  const refs = new Map<string, VolatileRef>()
  const ancestors = new Set<object>()

  const visit = (current: unknown, path: string[]): void => {
    if (isVolatileRef(current)) {
      refs.set(path.join(PATH_KEY_SEPARATOR), current)
      return
    }
    if (!isPlainObject(current) && !Array.isArray(current)) return
    if (ancestors.has(current)) return
    ancestors.add(current)
    try {
      for (const [key, child] of Object.entries(current)) {
        visit(child, [...path, key])
      }
    } finally {
      ancestors.delete(current)
    }
  }

  visit(value, [])
  return refs
}

function writeVolatile(ref: VolatileRef, value: unknown): void {
  const write = (ref as unknown as Record<symbol, unknown>)[VOLATILE_WRITE]
  if (typeof write !== 'function') throw new Error('Invalid volatile reference')
  write.call(ref, value)
}

function isValidRoute(value: unknown): value is { provider: string; model: string } {
  return (
    isPlainObject(value) &&
    typeof value.provider === 'string' &&
    value.provider.length > 0 &&
    typeof value.model === 'string' &&
    value.model.length > 0
  )
}

function isRowModelValid(rowId: string, config: AuxiliaryRowConfig): boolean {
  if (!config || typeof config !== 'object') return false
  const isShared = rowId === 'auxiliary-model'
  const model = config.model
  if (model === 'automatic') return isShared
  if (model === 'primary' || model === 'auxiliary') return !isShared
  if (!isValidRoute(model)) return false
  return config.reasoningEffort === undefined ||
    (typeof config.reasoningEffort === 'string' && config.reasoningEffort.length > 0)
}

function listLoaderEntries(loader: unknown): DshLoaderEntry[] {
  if (loader === null || typeof loader !== 'object') return []
  const record = loader as {
    entries?: unknown
    root?: unknown
  }
  if (typeof record.entries === 'function') {
    return Array.from((record.entries as () => Iterable<DshLoaderEntry>).call(loader))
  }

  const found: DshLoaderEntry[] = []
  const visited = new Set<object>()
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || visited.has(node)) return
    visited.add(node)
    const candidate = node as {
      options?: unknown
      children?: unknown
    }
    if (isPlainObject(candidate.options)) {
      found.push(node as DshLoaderEntry)
    }
    const children = candidate.children
    if (children instanceof Map) {
      for (const child of children.values()) walk(child)
    } else if (Array.isArray(children)) {
      for (const child of children) walk(child)
    } else if (isPlainObject(children)) {
      for (const child of Object.values(children)) walk(child)
    }
  }
  walk(record.root)
  return found
}

function applyOneEntry(
  entry: DshLoaderEntry,
  config: AuxiliaryRowConfig,
): { ok: true; modelSnapshot: unknown } | { ok: false } {
  const fiber = entry.fiber
  if (entry.disabled === true || !fiber || fiber.uid == null) return { ok: false }

  const mergedRawConfig: Record<string, unknown> = {
    ...(isPlainObject(fiber.rawConfig) ? fiber.rawConfig : {}),
    model: config.model,
  }
  if (config.reasoningEffort !== undefined) {
    mergedRawConfig.reasoningEffort = config.reasoningEffort
  } else {
    delete mergedRawConfig.reasoningEffort
  }
  const candidate = fiber.resolveConfig(mergedRawConfig)
  const oldRefs = collectVolatileRefs(fiber.effectiveConfig)
  const newRefs = collectVolatileRefs(candidate)
  if (oldRefs.size !== newRefs.size) return { ok: false }

  const updates: Array<{ ref: VolatileRef; prev: unknown; value: unknown }> = []
  for (const [key, oldRef] of oldRefs) {
    const newRef = newRefs.get(key)
    if (!newRef) return { ok: false }
    const prevValue = oldRef.get()
    const nextValue = newRef.get()
    if (!isDeepStrictEqual(prevValue, nextValue)) {
      updates.push({ ref: oldRef, prev: prevValue, value: nextValue })
    }
  }

  const appliedUpdates: Array<{ ref: VolatileRef; prev: unknown }> = []
  try {
    for (const update of updates) {
      writeVolatile(update.ref, update.value)
      appliedUpdates.push({ ref: update.ref, prev: update.prev })
    }
  } catch (err) {
    for (let i = appliedUpdates.length - 1; i >= 0; i -= 1) {
      try {
        writeVolatile(appliedUpdates[i]!.ref, appliedUpdates[i]!.prev)
      } catch {
        // Best-effort rollback of already-written volatile refs
      }
    }
    throw err
  }
  fiber.rawConfig = mergedRawConfig

  const effectiveModel = (fiber.effectiveConfig as { model?: unknown } | null | undefined)?.model
  return {
    ok: true,
    modelSnapshot:
      effectiveModel !== null &&
      typeof effectiveModel === 'object' &&
      typeof (effectiveModel as { get?: unknown }).get === 'function'
        ? (effectiveModel as VolatileRef).get()
        : undefined,
  }
}

export async function applyAuxiliaryRows(
  ctx: DshContext,
  params: RuntimeApplyAuxiliaryParams,
): Promise<RuntimeApplyAuxiliaryResult> {
  const applied: string[] = []
  const missing: string[] = []
  const appliedConfigs: Record<string, AuxiliaryRowConfig> = {}
  const appliedRawConfigs: Record<string, AuxiliaryRowConfig> = {}
  const effectiveModels: Record<string, unknown> = {}
  const rows = Array.isArray(params?.rows) ? params.rows : []

  let entries: DshLoaderEntry[] = []
  try {
    const loader = ctx.get?.('loader') ?? ctx.loader
    entries = listLoaderEntries(loader)
  } catch {
    entries = []
  }

  for (const row of rows) {
    const rowId = typeof row?.id === 'string' ? row.id : ''
    const expectedName = EXPECTED_PLUGIN_BY_ID[rowId]
    if (!expectedName || !isRowModelValid(rowId, row.config)) {
      missing.push(rowId)
      continue
    }

    const entry = entries.find(
      (candidate) =>
        candidate?.options?.id === rowId &&
        candidate?.options?.name === expectedName,
    )
    if (!entry) {
      missing.push(rowId)
      continue
    }

    try {
      const outcome = applyOneEntry(entry, row.config)
      if (!outcome.ok) {
        missing.push(rowId)
        continue
      }
      applied.push(rowId)
      appliedConfigs[rowId] = structuredClone(row.config)
      if (isPlainObject(entry.fiber?.rawConfig)) {
        appliedRawConfigs[rowId] = structuredClone(entry.fiber.rawConfig) as AuxiliaryRowConfig
      }
      if (outcome.modelSnapshot !== undefined) effectiveModels[rowId] = outcome.modelSnapshot
    } catch {
      missing.push(rowId)
    }
  }

  return { applied, missing, appliedConfigs, appliedRawConfigs, effectiveModels }
}
