/**
 * High-level ClientEngine adapter over NdjsonSocketClient.
 * Every RPC method is generated from CLIENT_RPC_SPECS so wire name, params,
 * default params and timeout policy stay single-sourced with the protocol contract.
 */

import type { NdjsonSocketClient } from './ndjson.js'
import {
  CLIENT_RPC_SPECS,
  type BridgeEvent,
  type BridgeMethod,
  type ClientEngine,
  type ClientEngineRpcMethods,
  type DisconnectInfo,
} from './types.js'

type ClientRpcKey = keyof typeof CLIENT_RPC_SPECS

interface RuntimeRpcSpec {
  readonly wire: BridgeMethod
  readonly resolveTimeoutMs?: (params: never) => number | undefined
}

export function createSocketClientEngine(client: NdjsonSocketClient): ClientEngine {
  client.onProtocolError((err) => {
    client.notifyExternalDisconnect({
      reason: `Protocol error (${err.code}): ${err.message}`,
    })
  })

  const rpcMethods: Record<string, (params?: unknown) => Promise<unknown>> = {}
  for (const key of Object.keys(CLIENT_RPC_SPECS) as ClientRpcKey[]) {
    const spec = CLIENT_RPC_SPECS[key] as RuntimeRpcSpec
    rpcMethods[key] = (params?: unknown) => {
      const resolvedParams = params === undefined ? {} : params
      const timeoutMs = spec.resolveTimeoutMs?.(resolvedParams as never)
      return client.request(spec.wire, resolvedParams as never, timeoutMs === undefined ? undefined : { timeoutMs })
    }
  }

  return {
    ...(rpcMethods as ClientEngineRpcMethods),
    onEvent(listener: (event: BridgeEvent, seq: number) => void) {
      return client.onEvent(listener)
    },
    onDisconnect(listener: (info: DisconnectInfo) => void) {
      return client.onDisconnect(listener)
    },
    close() {
      client.close()
    },
  }
}
