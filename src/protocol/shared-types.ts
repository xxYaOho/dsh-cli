/**
 * Shared primitive types and constants used by both Wire protocol and CLI configuration.
 * Must stay dependency-free (no imports from cli/tui/bridge or higher protocol modules).
 */

export const PI_AI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

export type PiAiThinkingLevel = (typeof PI_AI_THINKING_LEVELS)[number]

export const PI_AI_PROTOCOLS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const

export type PiAiProtocol = (typeof PI_AI_PROTOCOLS)[number]

export const PI_AI_PROTOCOL_OPTIONS = [
  { id: 'openai-completions', label: 'OpenAI (Completions)' },
  { id: 'openai-responses', label: 'OpenAI (Responses)' },
  { id: 'anthropic-messages', label: 'Anthropic (Messages)' },
  { id: 'google-generative-ai', label: 'Google (Gemini)' },
] as const

export type ModelInputModality = 'text' | 'image'

export interface ModelSelectionOverride {
  provider?: string
  model?: string
  /** Adapter-owned opaque ReasoningEffortId */
  effort?: string
}

export type AuxiliaryRowConfig = {
  model: 'primary' | 'auxiliary' | 'automatic' | { provider: string; model: string }
  reasoningEffort?: string
}
