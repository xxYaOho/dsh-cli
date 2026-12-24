import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  parseBundledSkillMarkdown,
  registerBundledSkills,
  resolvePackageRoot,
} from '../../dist/bridge/bundled-skills.js'
import type {
  DshContext,
  DshSkillProvider,
  DshSkillProviderControl,
} from '../../dist/bridge/dsh-types.js'

test('parseBundledSkillMarkdown parses frontmatter name, description, whenToUse and body', () => {
  const parsed = parseBundledSkillMarkdown(
    [
      '---',
      'name: dsc-manual',
      'description: "Short routing summary"',
      'whenToUse: Trigger on dsc config',
      '---',
      '',
      '# Title',
      'Body text.',
    ].join('\n'),
    'fallback',
  )
  assert.equal(parsed.name, 'dsc-manual')
  assert.equal(parsed.description, 'Short routing summary')
  assert.equal(parsed.whenToUse, 'Trigger on dsc config')
  assert.equal(parsed.content, '# Title\nBody text.')
})

test('registerBundledSkills exposes dsc-manual with bundled rank 600 and resolved reference doc paths', async () => {
  let registered: DshSkillProvider | null = null
  let disposed = false

  const mockCtx = {
    skills: {
      async list() {
        return []
      },
      registerProvider(create: (control: DshSkillProviderControl) => DshSkillProvider) {
        const controller = new AbortController()
        registered = create({
          signal: controller.signal,
          invalidate() {},
        })
        return () => {
          disposed = true
          controller.abort()
        }
      },
    },
  } as unknown as DshContext

  const dispose = registerBundledSkills(mockCtx)
  assert.ok(registered, 'provider should be registered')
  const provider = registered as DshSkillProvider
  assert.equal(provider.name, 'dsh-cli-bundled')

  const listed = await provider.list({})
  assert.equal(listed.complete, true)
  assert.equal(listed.candidates.length, 1)

  const candidate = listed.candidates[0]!
  assert.equal(candidate.name, 'dsc-manual')
  assert.equal(candidate.source, 'bundled')
  assert.equal(candidate.rank, 600)
  assert.equal(candidate.invocation.modelInvocable, true)
  assert.equal(candidate.invocation.userInvocable, true)
  assert.ok(candidate.description.length > 0)
  assert.ok(candidate.whenToUse && candidate.whenToUse.length > 0)
  assert.ok(candidate.resourceBase && candidate.resourceBase.kind === 'directory')

  const loaded = await provider.get(candidate, {})
  assert.ok(loaded, 'get() should return full skill definition')
  assert.match(loaded.content, /cli-reference\.md/)
  assert.match(loaded.content, /mcp\.md/)
  assert.match(loaded.content, /interactive\.md/)

  // Verify all referenced documents actually exist on disk
  const pkgRoot = resolvePackageRoot()
  for (const file of ['cli-reference.md', 'mcp.md', 'interactive.md']) {
    assert.equal(fs.existsSync(path.join(pkgRoot, 'documents', file)), true)
  }

  dispose()
  assert.equal(disposed, true)
})
