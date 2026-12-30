/**
 * Central definitions for the boolean multimodal switch.
 *
 * The boolean switch maps onto the existing DSH input modality declarations:
 * false -> ["text"], true -> ["text", "image"]. Capability remains text+image
 * for model-level overrides and text-only for explicit false switches.
 *
 * Environment naming note: runtime overrides in dsc historically use the
 * DSH_CLI_* prefix, while dsc-owned installer/update variables use DSC_*.
 * Keep every accepted env name here so the final naming decision is a
 * one-line change.
 */

import type { ModelInputModality } from '../protocol/shared-types.js'

/** Accepted environment variable names for the boolean multimodal switch, in lookup order. */
export const MULTIMODAL_ENV_VARS = ['DSH_CLI_MULTIMODAL', 'DSC_MULTIMODAL'] as const

/** Primary documented environment variable name. */
export const MULTIMODAL_PRIMARY_ENV = MULTIMODAL_ENV_VARS[0]

/** Map the boolean switch onto DSH input modality declarations. */
export function modalitiesForMultimodal(enabled: boolean): ModelInputModality[] {
  return enabled ? ['text', 'image'] : ['text']
}
