import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ProtocolError, type BridgeEvent, type StatusSnapshot } from '../../dist/protocol/types.js'
import { foldHistory, createSessionAdapter, type SessionAdapterDeps } from '../../dist/bridge/session-adapter.js'
import type {
  DshAgent,
  DshAttachmentStore,
  DshContext,
  DshImageAttachmentRef,
  DshSaveImageAttachment,
  DshSession,
  DshUserMessage,
} from '../../dist/bridge/dsh-types.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])

function baseStatus(): StatusSnapshot {
  return {
    provider: 'test-provider',
    model: 'test-model',
    routeSource: 'test',
    permission: 'workspace-write',
    planMode: false,
    cwd: '/tmp/test-cwd',
  }
}

async function createHarness(options: { attachments?: DshAttachmentStore; inputModalities?: readonly string[] } = {}) {
  const events: BridgeEvent[] = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const services = new Map<string, unknown>()
  if (options.attachments !== undefined) services.set('attachments', options.attachments)
  const followups: DshUserMessage[] = []
  const steers: DshUserMessage[] = []
  let createdAgent: DshAgent | undefined
  let createdSession: DshSession | undefined

  const ctx = {
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = listeners.get(event)
      if (set === undefined) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    get(name: string) {
      return services.get(name)
    },
    agents: {
      async create(params: { sessionId: string }) {
        const session: DshSession = { id: params.sessionId }
        const agent = {
          id: params.sessionId,
          ctx,
          session,
          status: 'idle',
          model: {
            current: () => ({ provider: 'test-provider', model: 'test-model' }),
            select: () => {},
          },
          followup: (message: DshUserMessage) => {
            followups.push(message)
          },
          steer: (message: DshUserMessage) => {
            steers.push(message)
          },
          cancel: () => {},
          whenIdle: async () => {},
        } as unknown as DshAgent
        createdAgent = agent
        createdSession = session
        return { agent, dispose: async () => {} }
      },
      async resume() {
        throw new Error('resume is not used')
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }),
    },
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => ({ events: [] }),
    },
    workingDirectory: {
      get: () => '/tmp/test-cwd',
      ensure: async () => '/tmp/test-cwd',
      set: async () => {},
    },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async (provider: string, model: string) => {
        if (options.inputModalities === undefined) throw new Error('not used')
        return { provider, id: model, name: model, inputModalities: options.inputModalities }
      },
    },
    skills: { list: async () => [] },
    credentials: {},
  } as unknown as DshContext

  const deps: SessionAdapterDeps = {
    emit: (event) => events.push(event),
    buildStatus: async () => baseStatus(),
  }
  const adapter = createSessionAdapter(ctx, deps)
  const created = await adapter.create({ cwd: '/tmp/test-cwd' })
  assert.ok(createdAgent)
  assert.ok(createdSession)
  return {
    adapter,
    sessionId: created.sessionId,
    followups,
    steers,
    emitSession(event: Record<string, unknown>, session: DshSession = createdSession as DshSession): void {
      for (const listener of listeners.get('session/event') ?? []) listener(session, event)
    },
  }
}

function fakeStore(calls: DshSaveImageAttachment[][]): DshAttachmentStore {
  let next = 0
  return {
    async saveImages(inputs) {
      calls.push(inputs.map((input) => ({ ...input })))
      return inputs.map((input): DshImageAttachmentRef => {
        next += 1
        return {
          attachmentId: `sha256:${String(next).padStart(64, '0')}`,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          width: 1,
          height: 1,
          ...(input.name === undefined ? {} : { name: input.name }),
        }
      })
    },
  }
}

test('foldHistory strips image mapping blocks, keeps per-turn images, and returns session-wide catalog', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    {
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [
          {
            type: 'text',
            text: [
              '第一张 [image-1]',
              '',
              '[image-map]',
              '[image-1] attached: /tmp/a one.png',
              '[/image-map]',
            ].join('\n'),
          },
        ],
      },
    },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'A1' }] } } },
    { type: 'turn/start', data: { turn: 2 } },
    {
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [
          {
            type: 'text',
            text: [
              '再看 [image-1] 和 [image-2]',
              '',
              '[image-map]',
              '[image-1] referenced: /tmp/a one.png',
              '[image-2] attached: /tmp/b.png',
              '[/image-map]',
            ].join('\n'),
          },
        ],
      },
    },
    { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'A2' }] } } },
  ]
  const history = foldHistory(events, 1)
  assert.equal(history.totalTurns, 2)
  assert.equal(history.omittedTurns, 1)
  assert.equal(history.turns.length, 1)
  assert.equal(history.turns[0]?.userText, '再看 [image-1] 和 [image-2]')
  assert.deepEqual(history.turns[0]?.images, [
    { index: 1, path: '/tmp/a one.png' },
    { index: 2, path: '/tmp/b.png' },
  ])
  assert.deepEqual(history.images, [
    { index: 1, path: '/tmp/a one.png' },
    { index: 2, path: '/tmp/b.png' },
  ])
})

test('turn.send attaches admitted images after the text block and preserves order', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-bridge-images-'))
  const pngPath = path.join(root, 'shot one.png')
  const jpgPath = path.join(root, 'photo.jpg')
  fs.writeFileSync(pngPath, PNG)
  fs.writeFileSync(jpgPath, JPEG)
  const storeCalls: DshSaveImageAttachment[][] = []
  const h = await createHarness({ attachments: fakeStore(storeCalls) })
  try {
    const text = [
      '[image-1] 和 [image-2]',
      '',
      '[image-map]',
      `[image-1] attached: ${pngPath}`,
      `[image-2] attached: ${jpgPath}`,
      '[/image-map]',
    ].join('\n')
    await h.adapter.send({
      sessionId: h.sessionId,
      text,
      files: [],
      images: [
        { index: 1, path: pngPath },
        { index: 2, path: jpgPath },
      ],
      mode: 'followup',
    })

    assert.equal(storeCalls.length, 1)
    assert.deepEqual(
      storeCalls[0]?.map((input) => [input.mediaType, input.name, input.data.byteLength]),
      [
        ['image/png', 'shot one.png', PNG.byteLength],
        ['image/jpeg', 'photo.jpg', JPEG.byteLength],
      ],
    )
    assert.equal(h.followups.length, 1)
    const content = h.followups[0]?.content ?? []
    assert.equal(content.length, 3)
    assert.deepEqual(content[0], { type: 'text', text })
    assert.equal(content[1]?.type, 'image')
    assert.equal(content[1]?.attachment?.mediaType, 'image/png')
    assert.equal(content[1]?.attachment?.name, 'shot one.png')
    assert.equal(content[2]?.type, 'image')
    assert.equal(content[2]?.attachment?.mediaType, 'image/jpeg')
    assert.equal(content[2]?.attachment?.name, 'photo.jpg')

    await h.adapter.send({
      sessionId: h.sessionId,
      text: 'steer text',
      files: [],
      images: [{ index: 3, path: pngPath }],
      mode: 'steer',
    })
    assert.equal(h.steers.length, 1)
    assert.equal(h.steers[0]?.content[1]?.type, 'image')
    assert.equal(storeCalls.length, 2)
  } finally {
    await h.adapter.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('steer cancelled during image admission rejects TURN_CANCELLED without reaching agent.steer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-bridge-images-'))
  const pngPath = path.join(root, 'shot.png')
  fs.writeFileSync(pngPath, PNG)
  let releaseSave!: () => void
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const gate = new Promise<void>((resolve) => {
    releaseSave = resolve
  })
  const store: DshAttachmentStore = {
    async saveImages() {
      markStarted()
      await gate
      return [{
        attachmentId: `sha256:${'1'.repeat(64)}`,
        mediaType: 'image/png',
        bytes: PNG.byteLength,
        width: 1,
        height: 1,
        name: 'shot.png',
      }]
    },
  }
  const h = await createHarness({ attachments: store, inputModalities: ['text', 'image'] })
  try {
    const pending = h.adapter.send({
      sessionId: h.sessionId,
      text: 'steer [image-1]',
      files: [],
      images: [{ index: 1, path: pngPath }],
      messageId: 'steer-image-cancel',
      mode: 'steer',
    })
    await started
    await h.adapter.cancel({ sessionId: h.sessionId })
    releaseSave()
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof ProtocolError && error.code === 'TURN_CANCELLED',
    )
    assert.equal(h.steers.length, 0, 'cancelled steer must not be admitted to the agent after cancel')
  } finally {
    releaseSave()
    await h.adapter.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('steer awaiting image admission rejects SESSION_NOT_ACTIVE after the session switches', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-bridge-images-'))
  const pngPath = path.join(root, 'shot.png')
  fs.writeFileSync(pngPath, PNG)
  let releaseSave!: () => void
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const gate = new Promise<void>((resolve) => {
    releaseSave = resolve
  })
  const store: DshAttachmentStore = {
    async saveImages() {
      markStarted()
      await gate
      return [{
        attachmentId: `sha256:${'2'.repeat(64)}`,
        mediaType: 'image/png',
        bytes: PNG.byteLength,
        width: 1,
        height: 1,
        name: 'shot.png',
      }]
    },
  }
  const h = await createHarness({ attachments: store, inputModalities: ['text', 'image'] })
  try {
    const pending = h.adapter.send({
      sessionId: h.sessionId,
      text: 'steer [image-1]',
      files: [],
      images: [{ index: 1, path: pngPath }],
      messageId: 'steer-image-switch',
      mode: 'steer',
    })
    await started
    await h.adapter.create({ cwd: '/tmp/other-cwd' })
    releaseSave()
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof ProtocolError && error.code === 'SESSION_NOT_ACTIVE',
    )
    assert.equal(h.steers.length, 0, 'steer from the replaced session must not reach any agent')
  } finally {
    releaseSave()
    await h.adapter.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('turn.send without images stays text-only and does not require an attachment store', async () => {
  const h = await createHarness()
  try {
    await h.adapter.send({
      sessionId: h.sessionId,
      text: 'plain text',
      files: [],
      mode: 'followup',
    })
    assert.deepEqual(h.followups[0]?.content, [{ type: 'text', text: 'plain text' }])
  } finally {
    await h.adapter.dispose()
  }
})

test('turn.send reports attachment failures before queueing the message', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-bridge-images-'))
  const pngPath = path.join(root, 'real.png')
  const fakePath = path.join(root, 'fake.png')
  fs.writeFileSync(pngPath, PNG)
  fs.writeFileSync(fakePath, 'not an image')
  const failures: DshAttachmentStore = {
    async saveImages() {
      throw new Error('disk full')
    },
  }
  const storeCalls: DshSaveImageAttachment[][] = []
  const withStore = await createHarness({ attachments: fakeStore(storeCalls) })
  const withoutStore = await createHarness()
  const failingStore = await createHarness({ attachments: failures })
  try {
    await assert.rejects(
      withoutStore.adapter.send({
        sessionId: withoutStore.sessionId,
        text: '[image-1]',
        files: [],
        images: [{ index: 1, path: pngPath }],
        mode: 'followup',
      }),
      (error: unknown) => error instanceof ProtocolError && error.code === 'IMAGE_ATTACHMENTS_UNAVAILABLE',
    )
    assert.equal(withoutStore.followups.length, 0)

    await assert.rejects(
      withStore.adapter.send({
        sessionId: withStore.sessionId,
        text: '[image-1]',
        files: [],
        images: [{ index: 1, path: path.join(root, 'missing.png') }],
        mode: 'followup',
      }),
      (error: unknown) => error instanceof ProtocolError && error.code === 'IMAGE_READ_FAILED',
    )
    assert.equal(withStore.followups.length, 0)

    await assert.rejects(
      withStore.adapter.send({
        sessionId: withStore.sessionId,
        text: '[image-1]',
        files: [],
        images: [{ index: 1, path: fakePath }],
        mode: 'followup',
      }),
      (error: unknown) => error instanceof ProtocolError && error.code === 'UNSUPPORTED_IMAGE_TYPE',
    )
    assert.equal(storeCalls.length, 0)

    await assert.rejects(
      withStore.adapter.send({
        sessionId: withStore.sessionId,
        text: '[image-1]',
        files: [],
        images: [
          { index: 1, path: pngPath },
          { index: 1, path: pngPath },
        ],
        mode: 'followup',
      }),
      (error: unknown) => error instanceof ProtocolError && error.code === 'INVALID_IMAGE_REFERENCE',
    )
    assert.equal(storeCalls.length, 0)

    await assert.rejects(
      failingStore.adapter.send({
        sessionId: failingStore.sessionId,
        text: '[image-1]',
        files: [],
        images: [{ index: 1, path: pngPath }],
        mode: 'followup',
      }),
      (error: unknown) => error instanceof ProtocolError && error.code === 'IMAGE_ATTACHMENT_FAILED',
    )
    assert.equal(failingStore.followups.length, 0)
  } finally {
    await withStore.adapter.dispose()
    await withoutStore.adapter.dispose()
    await failingStore.adapter.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('turn.send blocks new images for models whose resolved input modalities omit image', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-bridge-images-'))
  const pngPath = path.join(root, 'shot.png')
  fs.writeFileSync(pngPath, PNG)
  const textOnlyStoreCalls: DshSaveImageAttachment[][] = []
  const imageStoreCalls: DshSaveImageAttachment[][] = []
  const textOnly = await createHarness({ attachments: fakeStore(textOnlyStoreCalls), inputModalities: ['text'] })
  const imageCapable = await createHarness({ attachments: fakeStore(imageStoreCalls), inputModalities: ['text', 'image'] })
  const emptyModalities = await createHarness({ attachments: fakeStore([]), inputModalities: [] })
  try {
    await assert.rejects(
      textOnly.adapter.send({
        sessionId: textOnly.sessionId,
        text: '截图在 [image-1]',
        files: [],
        images: [{ index: 1, path: pngPath }],
        mode: 'followup',
      }),
      (error: unknown) => {
        assert.ok(error instanceof ProtocolError)
        assert.equal(error.code, 'MODEL_DOES_NOT_SUPPORT_IMAGES')
        assert.ok(error.message.includes('test-provider/test-model'))
        assert.ok(error.message.includes('--default-input'))
        return true
      },
    )
    assert.equal(textOnlyStoreCalls.length, 0, 'text-only model must reject before admitting image bytes')
    assert.equal(textOnly.followups.length, 0)

    // Plain text still works on a text-only model.
    await textOnly.adapter.send({ sessionId: textOnly.sessionId, text: 'plain', files: [], mode: 'followup' })
    assert.equal(textOnly.followups.length, 1)

    await assert.rejects(
      emptyModalities.adapter.send({
        sessionId: emptyModalities.sessionId,
        text: '截图在 [image-1]',
        files: [],
        images: [{ index: 1, path: pngPath }],
        mode: 'followup',
      }),
      (error: unknown) => error instanceof ProtocolError && error.code === 'MODEL_DOES_NOT_SUPPORT_IMAGES',
    )

    await imageCapable.adapter.send({
      sessionId: imageCapable.sessionId,
      text: '截图在 [image-1]',
      files: [],
      images: [{ index: 1, path: pngPath }],
      mode: 'followup',
    })
    assert.equal(imageStoreCalls.length, 1)
    assert.equal(imageCapable.followups[0]?.content[1]?.type, 'image')
  } finally {
    await textOnly.adapter.dispose()
    await imageCapable.adapter.dispose()
    await emptyModalities.adapter.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
