import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { createControlAdapter } from '../../dist/bridge/control-adapter.js'
import { createSessionAdapter } from '../../dist/bridge/session-adapter.js'
import { ModelEffortPolicy } from '../../dist/protocol/model-effort-policy.js'
import { DshTuiApp } from '../../dist/tui/app.js'
import type {
  BridgeEvent,
  ClientEngine,
  ConfigPreviewModelEffortsParams,
  ConfigPreviewModelEffortsResult,
  ConfigSetEffortParams,
  ConfigSetModelParams,
  RuntimeInitResult,
  SessionCreateParams,
  SessionResumeParams,
  StatusSnapshot,
} from '../../dist/protocol/types.js'
// @ts-expect-error TS5097: Node native test runner loads the .ts test helper directly
import { MemoryTerminal } from './memory-terminal.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(cond: () => boolean, timeoutMs = 2000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await sleep(5)
  }
}

interface ModelDef {
  id: string
  efforts?: string[]
  defaultEffort?: string
}

const MODELS: readonly ModelDef[] = [
  { id: 'sonnet', efforts: ['low', 'medium', 'high'] },
  { id: 'other', efforts: ['low', 'medium', 'high'] },
  { id: 'low-only', efforts: ['low'] },
  { id: 'off-mixed', efforts: ['off', 'low', 'high'], defaultEffort: 'off' },
  { id: 'plain' },
]

const PROVIDER = 'p'

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  off: 'Disable extended reasoning for immediate responses.',
  low: 'Light reasoning for simple tasks and quick iterations.',
  medium: 'Balanced speed and reasoning depth for everyday coding.',
  high: 'Deep reasoning for complex debugging and multi-step design.',
}

interface RealHarnessOptions {
  fallback: { provider: string; model: string; reasoningEffort?: string }
  initialSelection?: { provider?: string; model?: string; effort?: string }
}

interface RealHarness {
  app: DshTuiApp
  mt: MemoryTerminal
  sessionId: () => string
  pendingMutations: () => number
  close: () => Promise<void>
}

function modelInfo(modelId: string) {
  const model = MODELS.find((entry) => entry.id === modelId)
  if (model === undefined) throw new Error(`unknown model ${modelId}`)
  return {
    provider: PROVIDER,
    id: model.id,
    name: model.id,
    ...(model.efforts === undefined
      ? {}
      : {
          reasoning: {
            efforts: model.efforts.map((id) => ({ id, name: id })),
            ...(model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort }),
          },
        }),
  }
}

async function createRealHarness(options: RealHarnessOptions): Promise<RealHarness> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsc-real-effort-'))
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const storedSelections = new Map<string, { provider: string; model: string; reasoningEffort?: string }>()
  const effortPolicy = new ModelEffortPolicy()
  const eventListeners = new Set<(event: BridgeEvent, seq: number) => void>()
  const disconnectListeners = new Set<(info: { reason: string }) => void>()
  let seq = 0
  const emit = (event: BridgeEvent): void => {
    seq += 1
    for (const listener of eventListeners) listener(event, seq)
  }

  const makeAgent = (sessionId: string) => {
    const session = { id: sessionId }
    let selection = storedSelections.get(sessionId)
      ? { ...storedSelections.get(sessionId)! }
      : undefined
    const agent = {
      id: sessionId,
      ctx: {},
      session,
      status: 'idle',
      model: {
        current: () => (selection === undefined ? undefined : { ...selection }),
        select: (next: { provider: string; model: string; reasoningEffort?: string }) => {
          selection = { ...next }
          storedSelections.set(sessionId, { ...next })
        },
      },
      followup: () => {},
      steer: () => {},
      cancel: () => {},
      whenIdle: async () => {},
    }
    return { agent, session }
  }

  let currentPermission = 'workspace-write'
  const permissionService = {
    current: () => currentPermission,
    set: (_session: unknown, preset: string) => {
      currentPermission = preset
    },
    catalog: () => ({
      options: [
        { name: 'Workspace Write', value: 'workspace-write' },
        { name: 'Auto', value: 'auto' },
        { name: 'Read Only', value: 'read-only' },
      ],
    }),
  }
  const ctx = {
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = listeners.get(event)
      if (set === undefined) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => set?.delete(listener)
    },
    get: (name: string) => (name === 'permissionPresets' ? permissionService : undefined),
    agents: {
      async create(params: {
        sessionId: string
        agentOptions?: { provider: string; model: string; reasoningEffort?: string }
      }) {
        if (params.agentOptions !== undefined) {
          storedSelections.set(params.sessionId, { ...params.agentOptions })
        }
        const { agent } = makeAgent(params.sessionId)
        return { agent, dispose: async () => {} }
      },
      async resume(params: { resumeSessionId: string }) {
        const { agent } = makeAgent(params.resumeSessionId)
        return { agent, dispose: async () => {} }
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ ...options.fallback }),
    },
    sessionQuery: {
      listSessions: async () => [...storedSelections.keys()].map((id) => ({
        header: { id, cwd: workDir, live: true },
      })),
      readSession: async () => ({ events: [] }),
    },
    workingDirectory: {
      get: () => workDir,
      ensure: async () => workDir,
      set: async () => {},
    },
    llm: {
      listProviders: () => [{ id: PROVIDER, name: 'P' }],
      listModels: async () => MODELS.map((model) => ({ provider: PROVIDER, id: model.id, name: model.id })),
      resolveModelInfo: async (_provider: string, modelId: string) => modelInfo(modelId),
    },
    skills: { list: async () => [] },
    credentials: {},
  } as never

  let control!: ReturnType<typeof createControlAdapter>
  const sessions = createSessionAdapter(ctx, {
    emit,
    buildStatus: async (agent, session) => control.buildStatus(agent, session),
    listSkillsFor: async () => [],
    clearPending: () => {},
    rememberSelection: (sessionId, selection) => {
      effortPolicy.rememberSelection(sessionId, selection)
    },
    clearSessionSelection: (sessionId) => {
      effortPolicy.clearSession(sessionId)
    },
  })
  control = createControlAdapter(ctx, {
    sessions,
    emit,
    routeSource: 'test',
    dshVersion: '0.4.0',
    effortPolicy,
  })

  const initResult: RuntimeInitResult = await control.collectRuntimeCatalog()
  let pendingMutations = 0
  const runMutation = async <T>(fn: () => Promise<T>): Promise<T> => {
    pendingMutations += 1
    try {
      return await fn()
    } finally {
      pendingMutations -= 1
    }
  }
  const engine = {
    async init() {
      return initResult
    },
    async shutdown() {
      return { ok: true as const }
    },
    createSession: (params: SessionCreateParams) => sessions.create(params),
    listSessions: () => sessions.list(),
    resumeSession: (params: SessionResumeParams) => sessions.resume(params),
    setModel: (params: ConfigSetModelParams) => runMutation(() => control.setModel(params)),
    previewModelEfforts: async (
      params: ConfigPreviewModelEffortsParams,
    ): Promise<ConfigPreviewModelEffortsResult> => control.previewModelEfforts(params),
    setEffort: (params: ConfigSetEffortParams) => runMutation(() => control.setEffort(params)),
    onEvent: (listener: (event: BridgeEvent, seq: number) => void) => {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onDisconnect: (listener: (info: { reason: string }) => void) => {
      disconnectListeners.add(listener)
      return () => disconnectListeners.delete(listener)
    },
    close: () => {
      control.dispose()
      void sessions.dispose()
    },
  } as unknown as ClientEngine

  const initialSession = await sessions.create({
    cwd: workDir,
    ...(options.initialSelection === undefined ? {} : { initialSelection: options.initialSelection }),
  })
  const mt = new MemoryTerminal(100, 30, false)
  const app = new DshTuiApp(engine, initResult, initialSession, {
    version: '0.1.0',
    terminal: mt,
    locale: 'en',
    ephemeral: true,
  })
  app.start()
  app.tui.renderNow()
  return {
    app,
    mt,
    sessionId: () => app.sessionId,
    pendingMutations: () => pendingMutations,
    close: async () => {
      await app.dispose()
      control.dispose()
      await sessions.dispose()
      fs.rmSync(workDir, { recursive: true, force: true })
    },
  }
}

interface ActiveOverlayAccess {
  activeOverlay: { list: { render(width: number): string[] } } | null
}

function overlayList(app: DshTuiApp): { render(width: number): string[] } {
  const overlay = (app as unknown as ActiveOverlayAccess).activeOverlay
  assert.ok(overlay, 'expected an active overlay')
  return overlay.list
}

function readPreviewEffort(app: DshTuiApp): string {
  const text = overlayList(app)
    .render(100)
    .map((line) => stripTerminalSequences(line))
    .join('\n')
  const matches = Object.entries(EFFORT_DESCRIPTIONS).filter(([, description]) => text.includes(description))
  assert.equal(
    matches.length,
    1,
    `expected exactly one effort description in preview:\n${text}`,
  )
  return matches[0]![0]
}

async function pickModelViaOverlay(h: RealHarness, modelId: string): Promise<string> {
  await h.app.submitPrompt('/models')
  await waitFor(
    () => (h.app as unknown as ActiveOverlayAccess).activeOverlay !== null,
    1000,
    'models overlay open',
  )
  for (const ch of modelId) h.mt.emitInput(ch)
  const preview = readPreviewEffort(h.app)
  h.mt.emitInput('\r')
  await waitFor(
    () => (h.app as unknown as ActiveOverlayAccess).activeOverlay === null,
    1000,
    `overlay close for ${modelId}`,
  )
  await waitFor(() => h.pendingMutations() === 0, 1000, `mutation settle for ${modelId}`)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(h.app.status.model, modelId)
  return preview
}

async function expectPreviewMatchesActual(h: RealHarness, modelId: string): Promise<string> {
  const preview = await pickModelViaOverlay(h, modelId)
  assert.equal(
    h.app.status.effort,
    preview,
    `overlay preview ${preview} must match landed effort ${h.app.status.effort} for ${modelId}`,
  )
  return preview
}

test('real Bridge + TUI: startup fallback effort stays explicit and preview matches switch back', async () => {
  const h = await createRealHarness({
    fallback: { provider: PROVIDER, model: 'sonnet', reasoningEffort: 'high' },
    initialSelection: { provider: PROVIDER, model: 'sonnet' },
  })
  try {
    assert.equal(h.app.status.model, 'sonnet')
    assert.equal(h.app.status.effort, 'high', 'startup effort from agentDefaultModel fallback is active')

    assert.equal(await expectPreviewMatchesActual(h, 'low-only'), 'low')
    assert.equal(h.app.status.effort, 'low')

    // Issue 2 regression: startup alias effort was recorded from the effective fallback selection.
    assert.equal(await expectPreviewMatchesActual(h, 'sonnet'), 'high')
    assert.equal(h.app.status.effort, 'high')

    // off/none boundary: an off target does not turn inherited high into off, and preview matches.
    assert.equal(await expectPreviewMatchesActual(h, 'off-mixed'), 'high')

    // Explicit off on the current model does not propagate through inheritance or fallback.
    await h.app.submitPrompt('/effort off')
    await waitFor(() => h.app.status.effort === 'off', 1000, 'manual off')
    assert.equal(await expectPreviewMatchesActual(h, 'other'), 'low')
    assert.equal(h.app.status.effort, 'low')
    // Returning to the model that actually landed on off restores it.
    assert.equal(await expectPreviewMatchesActual(h, 'off-mixed'), 'off')
    assert.equal(h.app.status.effort, 'off')
  } finally {
    await h.close()
  }
})

test('real Bridge + TUI: preview stays consistent after /new and /resume with sticky desired effort', async () => {
  const h = await createRealHarness({
    fallback: { provider: PROVIDER, model: 'sonnet', reasoningEffort: 'high' },
    initialSelection: { provider: PROVIDER, model: 'sonnet' },
  })
  try {
    const firstSessionId = h.sessionId()
    assert.equal(await expectPreviewMatchesActual(h, 'other'), 'high')
    await h.app.submitPrompt('/effort low')
    await waitFor(() => h.app.status.effort === 'low', 1000, 'manual low on other')
    // Manual low is sticky across models; startup high is not restored over it.
    assert.equal(await expectPreviewMatchesActual(h, 'sonnet'), 'low')

    await h.app.submitPrompt('/new')
    await waitFor(() => h.sessionId() !== firstSessionId, 1000, 'fresh session')
    await h.app.submitPrompt(`/resume ${firstSessionId}`)
    await waitFor(() => h.sessionId() === firstSessionId, 1000, 'resume first session')

    // Preview must come from Bridge session memory, not a reset TUI-side table.
    assert.equal(await expectPreviewMatchesActual(h, 'other'), 'low')
    assert.equal(h.app.status.effort, 'low')
  } finally {
    await h.close()
  }
})

test('real Bridge + TUI: sameModel without effort previews and lands on the same fallback', async () => {
  const h = await createRealHarness({
    fallback: { provider: PROVIDER, model: 'other' },
    initialSelection: { provider: PROVIDER, model: 'other' },
  })
  try {
    assert.equal(h.app.status.model, 'other')
    assert.equal(h.app.status.effort, undefined, 'startup session has no selected effort')
    const preview = await expectPreviewMatchesActual(h, 'other')
    assert.equal(preview, 'low')
    assert.equal(h.app.status.effort, 'low')
  } finally {
    await h.close()
  }
})
