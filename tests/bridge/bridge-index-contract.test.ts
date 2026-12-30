import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const sourcePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/bridge/index.ts')

test('bridge index registers a typed onRequestMap with zero BridgeMethodMap casts', () => {
  const source = fs.readFileSync(sourcePath, 'utf8')
  assert.equal(source.includes('as BridgeMethodMap'), false)
  assert.equal(source.includes("as BridgeMethodMap[M]['result']"), false)
  assert.equal(source.includes('.onRequestMap('), true)
  assert.equal(source.includes('.onRequest('), false)
  assert.equal(source.includes("'runtime.applyAuxiliary':"), true)
  assert.equal(source.includes("'provider.discoverModels':"), true)
})
