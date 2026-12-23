import assert from 'node:assert/strict'
import test from 'node:test'
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import {
  classifyToolActivity,
  extractThinkingHeadline,
  renderBeachSurfWave,
  renderShimmerLabel,
  type ActivityGroup,
} from '../../dist/tui/activity-wave.js'
import {
  computeLineChanges,
  countDiffStats,
  formatFullDiffLines,
} from '../../dist/tui/diff-lines.js'

test('classifyToolActivity covers DSH tool categories without a Planning state', () => {
  const cases: Array<[string, ActivityGroup, boolean, string]> = [
    ['read', 'exploring', true, 'Reading'],
    ['read_image', 'exploring', true, 'Reading'],
    ['glob', 'exploring', true, 'Searching'],
    ['grep', 'exploring', true, 'Searching'],
    ['web_search', 'exploring', false, 'Browsing'],
    ['web_fetch', 'exploring', false, 'Browsing'],
    ['edit', 'acting', false, 'Editing'],
    ['write', 'acting', false, 'Editing'],
    ['apply_patch', 'acting', false, 'Editing'],
    ['str_replace_editor', 'acting', false, 'Editing'],
    ['bash', 'acting', false, 'Running'],
    ['pwsh', 'acting', false, 'Running'],
    ['send_message', 'acting', false, 'Delegating'],
    ['interrupt_agent', 'acting', false, 'Delegating'],
    ['subagent_start', 'acting', false, 'Delegating'],
    ['wait_agent', 'waiting', false, 'Waiting'],
    ['mcp__browser__read', 'acting', false, 'Calling'],
    ['unknown_extension_tool', 'acting', false, 'Calling'],
    ['planning', 'acting', false, 'Calling'],
  ]

  for (const [name, group, readOnlyExplore, verb] of cases) {
    const classified = classifyToolActivity(name, '{}')
    assert.equal(classified.group, group, name)
    assert.equal(classified.readOnlyExplore, readOnlyExplore, name)
    assert.equal(classified.verb, verb, name)
  }
})

test('classifyToolActivity extracts complete and partial JSON targets without throwing', () => {
  assert.equal(classifyToolActivity('web_search', '{"queries":["first query","second"]}').target, 'first query')
  assert.equal(classifyToolActivity('web_search', '{"query":"single query"}').target, 'single query')
  assert.equal(
    classifyToolActivity('web_search', '{"queries":["first \\"quoted\\" term", "second"').target,
    'first "quoted" term',
  )
  assert.equal(classifyToolActivity('read', '{"file_path":"src/half.ts').target, 'src/half.ts')
  assert.equal(classifyToolActivity('grep', '{"pattern":"needle","path":"src').target, 'needle in src')
  assert.equal(classifyToolActivity('bash', '{"command":"printf \\"ok\\""}').target, 'printf "ok"')
  assert.equal(classifyToolActivity('read', '{"path":').target, undefined)

  const malformed = [
    '{"queries":["unterminated',
    '{"pattern":"tail\\',
    '{"path":"bad\\u12',
    '{"command":"\\"escaped\\" and more',
  ]
  for (const args of malformed) {
    assert.doesNotThrow(() => classifyToolActivity('read', args))
  }
  assert.doesNotThrow(() => renderShimmerLabel('Thinking…', 72, 'thinking'))
})

test('extractThinkingHeadline returns the first markdown heading', () => {
  assert.equal(extractThinkingHeadline('draft\n##  Check **files**  ##\nbody'), 'Check **files**')
  assert.equal(extractThinkingHeadline('no heading here'), undefined)
})

test('B1 Gentle Surf renders six cells, changes frames and separates four rhythms', () => {
  const groups: ActivityGroup[] = ['thinking', 'exploring', 'acting', 'waiting']
  for (const group of groups) {
    const frames = Array.from({ length: 18 }, (_, tick) => renderBeachSurfWave(tick, group))
    assert.ok(new Set(frames).size > 1, `${group} must animate`)
    for (const frame of frames) assert.equal(visibleWidth(frame), 6, group)
  }

  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -10]) {
    assert.equal(visibleWidth(renderBeachSurfWave(invalid, 'thinking')), 6)
  }

  const firstColor = (group: ActivityGroup): string | undefined =>
    /\x1b\[(?:1;)?38;2;[0-9;]+m/.exec(renderBeachSurfWave(0, group))?.[0]
  assert.notEqual(firstColor('thinking'), firstColor('exploring'))
  assert.notEqual(firstColor('exploring'), firstColor('acting'))
  assert.notEqual(firstColor('acting'), firstColor('thinking'))

  const exploringPlain = Array.from({ length: 100 }, (_, tick) => stripTerminalSequences(renderBeachSurfWave(tick, 'exploring')))
  const waitingPlain = Array.from({ length: 100 }, (_, tick) => stripTerminalSequences(renderBeachSurfWave(tick, 'waiting')))
  assert.notDeepEqual(exploringPlain, waitingPlain)

  const firstRepeat = (frames: readonly string[]): number => frames.findIndex((frame, index) => index > 0 && frame === frames[0])
  assert.notEqual(firstRepeat(exploringPlain), firstRepeat(waitingPlain))
})

test('computeLineChanges and countDiffStats preserve additions, deletions and context', () => {
  const changes = computeLineChanges('one\ntwo\nthree', 'one\nchanged\nthree')
  assert.deepEqual(changes, [
    { kind: 'ctx', text: 'one' },
    { kind: 'del', text: 'two' },
    { kind: 'add', text: 'changed' },
    { kind: 'ctx', text: 'three' },
  ])
  assert.deepEqual(countDiffStats({ path: 'a.txt', oldText: 'one\ntwo\nthree', newText: 'one\nchanged\nthree' }), {
    adds: 1,
    dels: 1,
  })
  assert.deepEqual(computeLineChanges(null, 'a\nb'), [
    { kind: 'add', text: 'a' },
    { kind: 'add', text: 'b' },
  ])
})

test('formatFullDiffLines keeps more than 150 changed lines and wraps every width safely', () => {
  const newText = Array.from({ length: 170 }, (_, index) => `line ${String(index).padStart(3, '0')} 中文🚀`).join('\n')
  const diff = { path: 'src/完整补丁.ts', oldText: null, newText }
  const lines = formatFullDiffLines([diff], 20)
  assert.ok(lines.some((line) => line.includes('+ line 169')))
  assert.equal(lines.some((line) => line.includes('省略')), false)
  assert.ok(lines.length > 170)

  for (const width of [20, 40, 80, 120]) {
    const formatted = formatFullDiffLines([diff], width)
    for (const line of formatted) {
      assert.ok(visibleWidth(line) <= width, `diff line exceeds ${width}: ${line}`)
    }
  }
})
