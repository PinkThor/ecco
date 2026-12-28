/**
 * Ecco configuration shape + normalization.
 *
 * Storage lives in the extension's backend storage (`ecco.json`) because the
 * backend interceptor is what applies per-connection samplers at generation
 * time. Provider routing (allowed/excluded/fallbacks) intentionally does NOT
 * live here: it is written to the connection's own `metadata.nanogpt` so the
 * host's native NanoGPT provider applies it — one source of truth that
 * actually routes requests.
 */

import { DEFAULT_IDR_RATE, DEFAULT_RANK_CONFIG, DEFAULT_USAGE, type RankConfig, type UsageProfile } from './pricing'
import {
  DEFAULT_SELECTION,
  normalizeLibrary,
  normalizePromptDelta,
  normalizeSelection,
  resolvePrompts,
  type ConnectionPromptSelection,
  type PromptDelta,
} from './ecco-prompts'

/** Sampler keys, in the order the UI shows them. Null = do not send. */
export interface ConnectionSamplers {
  enabled: boolean
  maxTokens: number | null
  contextSize: number | null
  temperature: number | null
  topP: number | null
  minP: number | null
  topK: number | null
  frequencyPenalty: number | null
  presencePenalty: number | null
  repetitionPenalty: number | null
  streaming: boolean
}

export const DEFAULT_SAMPLERS: ConnectionSamplers = {
  enabled: false,
  maxTokens: null,
  contextSize: null,
  temperature: null,
  topP: null,
  minP: null,
  topK: null,
  frequencyPenalty: null,
  presencePenalty: null,
  repetitionPenalty: null,
  streaming: true,
}

export interface ConnectionEccoState {
  samplers: ConnectionSamplers
  /** Which library prompts this connection uses. The text lives in the library. */
  prompts: ConnectionPromptSelection
  /** provider -> epoch ms until which a promo/cheaper alert is dismissed. */
  ignoredPromos: Record<string, number>
}

export interface EccoUiPrefs {
  /** Provider table expanded. */
  showProviderTable: boolean
  /** Include unavailable providers in the table body. */
  showUnavailable: boolean
  /** Show the price-rank column in the connection list. */
  showRank: boolean
  /** Show the per-connection sampler editor. */
  showSamplers: boolean
  /** Show the per-connection prompt delta editor. */
  showPrompts: boolean
  /** Show usage/idr tuning fields. */
  showTuning: boolean
  /** Table sort key. */
  sortBy: 'rank' | 'in' | 'out' | 'session' | 'speed' | 'name'
  /** Sort direction; clicking the active column header flips it. */
  sortDir: 'asc' | 'desc'
  /**
   * Section open/closed state, keyed by a stable section id.
   *
   * Sections used to reset on every re-render because their open state lived
   * only in the DOM node. Re-rendering happens on every provider discovery
   * result, so a panel you had opened would silently snap shut while you were
   * reading it. Persisting per section keeps the layout still.
   */
  sectionOpen: Record<string, boolean>
}

export const DEFAULT_UI: EccoUiPrefs = {
  showProviderTable: true,
  showUnavailable: false,
  showRank: true,
  showSamplers: false,
  showPrompts: false,
  showTuning: false,
  sortBy: 'rank',
  sortDir: 'asc',
  sectionOpen: {},
}

/** Providers that must never receive sampler overrides. */
export const DEFAULT_SAMPLER_EXCLUDED_PROVIDERS = ['subq']

export interface EccoConfig {
  version: 1
  idrRate: number
  usage: UsageProfile
  rankConfig: RankConfig
  ui: EccoUiPrefs
  /**
   * The shared prompt library, authored once and reused by any connection.
   *
   * Kept at the config root rather than per connection: duplicating prompt text
   * per model means fifteen copies to fix when a typo is found, and they drift
   * silently. A connection only stores ids into this list.
   */
  prompts: PromptDelta[]
  connections: Record<string, ConnectionEccoState>
  /**
   * Providers whose sampler constraints make an override unsafe.
   *
   * SubQ Savant rejects any temperature but 1, cannot disable reasoning, and
   * counts reasoning tokens against max_tokens (see src/llm/providers/subq.ts),
   * so a per-connection sampler set would hard-fail requests. These providers
   * never receive interceptor sampler parameters.
   */
  samplerExcludedProviders: string[]
  /**
   * Ensure every LLM connection carries a reasoning binding whose delimited
   * parser can actually run. Unbound connections fall back to the user's
   * unbound preference, which can have `autoParse` off; that made the parser
   * (and the collapsing reasoning block) stop working for a whole connection
   * without any visible setting saying so. The guard fills a missing binding
   * from that unbound preference, forces `autoParse`, and repairs delimiters
   * that resolve to nothing. It never rewrites a binding the user already
   * authored with a working delimiter pair.
   */
  reasoningGuard: boolean
  /**
   * Hide LumiBooks-managed lorebooks from the multi-select lorebook pickers
   * (always-active and this-chat "Add" dropdowns). The books still exist and
   * stay editable from the world book panel; only the pickers stop listing
   * them so hand-added books are not buried under generated ones.
   */
  hideLumibooksInPickers: boolean
  /**
   * Collapse the connection picker's "Recently Used" group on open. The header
   * stays clickable so the group can still be expanded on demand.
   */
  collapseRecentConnections: boolean
}

export function defaultConfig(): EccoConfig {
  return {
    version: 1,
    idrRate: DEFAULT_IDR_RATE,
    usage: { ...DEFAULT_USAGE },
    rankConfig: {
      ...DEFAULT_RANK_CONFIG,
      usage: { ...DEFAULT_USAGE },
      precisionMultipliers: { ...DEFAULT_RANK_CONFIG.precisionMultipliers },
    },
    ui: { ...DEFAULT_UI },
    prompts: [],
    connections: {},
    samplerExcludedProviders: [...DEFAULT_SAMPLER_EXCLUDED_PROVIDERS],
    reasoningGuard: true,
    hideLumibooksInPickers: true,
    collapseRecentConnections: true,
  }
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function optionalNum(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return null
  return Math.min(max, Math.max(min, parsed))
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/** Section ids are short and stable; reject anything else so storage stays small. */
function normalizeSectionOpen(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'boolean') continue
    if (!key || key.length > 120) continue
    out[key] = value
  }
  return out
}

export function normalizeSamplers(raw: unknown): ConnectionSamplers {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const base = DEFAULT_SAMPLERS
  return {
    enabled: bool(input.enabled, base.enabled),
    maxTokens: optionalNum(input.maxTokens, 1, 1_000_000),
    contextSize: optionalNum(input.contextSize, 1_024, 4_194_304),
    temperature: optionalNum(input.temperature, 0, 2),
    topP: optionalNum(input.topP, 0, 1),
    minP: optionalNum(input.minP, 0, 1),
    topK: optionalNum(input.topK, 0, 1_000),
    frequencyPenalty: optionalNum(input.frequencyPenalty, 0, 2),
    presencePenalty: optionalNum(input.presencePenalty, 0, 2),
    repetitionPenalty: optionalNum(input.repetitionPenalty, 0, 2),
    streaming: bool(input.streaming, true),
  }
}

function dedupeProviders(values: unknown[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

/**
 * Read one connection's prompt state, accepting BOTH storage shapes.
 *
 * v0.5.0 stored the text per connection as `{ enabled, items: PromptDelta[] }`.
 * v0.6.0 moved text into the shared library and left `{ enabled, active[] }`.
 * Reading the old shape as the new one silently dropped every prompt, so the
 * legacy branch is a real migration, not a compatibility nicety: it lifts the
 * items into the library (deduped by id) and selects them for that connection.
 * Without it, an upgrade deletes authored prompt text with no warning.
 */
function migrateConnectionPrompts(
  raw: unknown,
  library: PromptDelta[],
): ConnectionPromptSelection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_SELECTION }
  const input = raw as Record<string, any>

  // v0.6.0 shape.
  if (Array.isArray(input.active) || input.items === undefined) {
    return normalizeSelection(input)
  }

  // v0.5.0 shape: hoist items into the library, then select them here.
  const legacy = Array.isArray(input.items) ? input.items : []
  const active: string[] = []
  for (let index = 0; index < legacy.length; index += 1) {
    const item = normalizePromptDelta(legacy[index], index)
    if (!item) continue
    const existing = library.find((entry) => entry.id === item.id)
    if (!existing) {
      library.push(item)
      active.push(item.id)
      continue
    }
    // Same id, different text (two connections each holding a copy): keep both
    // rather than overwriting one model's prompt with another's.
    if (existing.text !== item.text) {
      const fork = { ...item, id: `${item.id}-${active.length}` }
      library.push(fork)
      active.push(fork.id)
    } else {
      active.push(item.id)
    }
  }
  return { enabled: input.enabled === true, active }
}

export function normalizeConfig(raw: unknown): EccoConfig {
  const base = defaultConfig()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const input = raw as Record<string, any>

  const usageIn = (input.usage && typeof input.usage === 'object' ? input.usage : {}) as Record<string, unknown>
  const usage: UsageProfile = {
    inputMin: num(usageIn.inputMin, base.usage.inputMin, 0, 10_000_000),
    inputTyp: num(usageIn.inputTyp, base.usage.inputTyp, 0, 10_000_000),
    inputMax: num(usageIn.inputMax, base.usage.inputMax, 0, 10_000_000),
    outputTyp: num(usageIn.outputTyp, base.usage.outputTyp, 0, 1_000_000),
    outputMax: num(usageIn.outputMax, base.usage.outputMax, 0, 1_000_000),
    cacheHitRate: num(usageIn.cacheHitRate, base.usage.cacheHitRate, 0, 1),
  }

  const rankIn = (input.rankConfig && typeof input.rankConfig === 'object' ? input.rankConfig : {}) as Record<string, any>
  const multIn = (rankIn.precisionMultipliers && typeof rankIn.precisionMultipliers === 'object'
    ? rankIn.precisionMultipliers
    : {}) as Record<string, unknown>
  const precisionMultipliers = { ...base.rankConfig.precisionMultipliers }
  for (const key of Object.keys(precisionMultipliers)) {
    const parsed = Number(multIn[key])
    if (Number.isFinite(parsed)) precisionMultipliers[key] = Math.min(2, Math.max(0, parsed))
  }

  const uiIn = (input.ui && typeof input.ui === 'object' ? input.ui : {}) as Record<string, unknown>
  const sortValues = new Set(['rank', 'in', 'out', 'session', 'speed', 'name'])

  const connections: Record<string, ConnectionEccoState> = {}
  const library = normalizeLibrary(input.prompts)
  const connIn = (input.connections && typeof input.connections === 'object' ? input.connections : {}) as Record<string, any>
  for (const [id, value] of Object.entries(connIn)) {
    if (!id || !value || typeof value !== 'object') continue
    const ignoredRaw = (value.ignoredPromos && typeof value.ignoredPromos === 'object' ? value.ignoredPromos : {}) as Record<string, unknown>
    const ignoredPromos: Record<string, number> = {}
    for (const [provider, until] of Object.entries(ignoredRaw)) {
      const parsed = Number(until)
      if (provider && Number.isFinite(parsed) && parsed > Date.now()) ignoredPromos[provider] = parsed
    }
    connections[id] = {
      samplers: normalizeSamplers(value.samplers),
      prompts: migrateConnectionPrompts(value.prompts, library),
      ignoredPromos,
    }
  }

  return {
    version: 1,
    idrRate: num(input.idrRate, base.idrRate, 1, 1_000_000),
    usage,
    rankConfig: {
      usage,
      idrRate: num(input.idrRate, base.idrRate, 1, 1_000_000),
      tpsCompetenceWeight: num(rankIn.tpsCompetenceWeight, base.rankConfig.tpsCompetenceWeight, 0, 1),
      precisionMultipliers,
    },
    ui: {
      showProviderTable: bool(uiIn.showProviderTable, base.ui.showProviderTable),
      showUnavailable: bool(uiIn.showUnavailable, base.ui.showUnavailable),
      showRank: bool(uiIn.showRank, base.ui.showRank),
      showSamplers: bool(uiIn.showSamplers, base.ui.showSamplers),
      showPrompts: bool(uiIn.showPrompts, base.ui.showPrompts),
      showTuning: bool(uiIn.showTuning, base.ui.showTuning),
      sortBy: sortValues.has(String(uiIn.sortBy)) ? (uiIn.sortBy as EccoUiPrefs['sortBy']) : base.ui.sortBy,
      sortDir: uiIn.sortDir === 'desc' ? 'desc' : 'asc',
      sectionOpen: normalizeSectionOpen(uiIn.sectionOpen),
    },
    prompts: library,
    connections,
    reasoningGuard: bool(input.reasoningGuard, base.reasoningGuard),
    hideLumibooksInPickers: bool(input.hideLumibooksInPickers, base.hideLumibooksInPickers),
    collapseRecentConnections: bool(input.collapseRecentConnections, base.collapseRecentConnections),
    // Provider ids are case-insensitive: ' SubQ ' and 'subq' are the same
    // provider, so collapse on the normalized form and keep the first spelling.
    samplerExcludedProviders: Array.isArray(input.samplerExcludedProviders)
      ? dedupeProviders(input.samplerExcludedProviders)
      : [...DEFAULT_SAMPLER_EXCLUDED_PROVIDERS],
  }
}

/** Drop expired ignore-for-today entries so a stale list never hides a real alert. */
export function pruneIgnored(config: EccoConfig, now = Date.now()): EccoConfig {
  let changed = false
  const connections: Record<string, ConnectionEccoState> = {}
  for (const [id, state] of Object.entries(config.connections)) {
    const kept: Record<string, number> = {}
    for (const [provider, until] of Object.entries(state.ignoredPromos ?? {})) {
      if (until > now) kept[provider] = until
      else changed = true
    }
    connections[id] = { ...state, prompts: state.prompts ?? DEFAULT_SELECTION, ignoredPromos: kept }
  }
  return changed ? { ...config, connections } : config
}

export function samplersFor(config: EccoConfig, connectionId: string | null | undefined): ConnectionSamplers {
  if (!connectionId) return DEFAULT_SAMPLERS
  return config.connections[connectionId]?.samplers ?? DEFAULT_SAMPLERS
}

/**
 * The library prompts a connection would actually send.
 *
 * Resolution lives in `ecco-prompts.ts` so "what is enabled" has exactly one
 * meaning; this is only the lookup into config.
 */
export function promptsFor(config: EccoConfig, connectionId: string | null | undefined): PromptDelta[] {
  if (!connectionId) return []
  return resolvePrompts(config.prompts ?? [], config.connections[connectionId]?.prompts)
}

/** Whether sampler overrides are unsafe for this provider. */
export function isSamplerExcluded(config: EccoConfig, provider: string | null | undefined): boolean {
  if (!provider) return false
  const normalized = provider.trim().toLowerCase()
  return (config.samplerExcludedProviders ?? DEFAULT_SAMPLER_EXCLUDED_PROVIDERS)
    .some((entry) => entry.toLowerCase() === normalized)
}

/**
 * Translate samplers into provider request parameters.
 *
 * Only explicitly-set values are returned; anything null keeps the preset's
 * own value, because interceptor parameters merge over the assembled preset
 * parameters rather than replacing them. `enabled` gates the whole set so a
 * connection with no sampler opinion behaves exactly like today.
 */
export function samplerParameters(samplers: ConnectionSamplers): Record<string, unknown> {
  if (!samplers.enabled) return {}
  const params: Record<string, unknown> = {}
  const set = (key: keyof ConnectionSamplers, apiKey: string) => {
    const value = samplers[key]
    if (typeof value === 'number' && Number.isFinite(value)) params[apiKey] = value
  }
  set('maxTokens', 'max_tokens')
  set('contextSize', 'max_context_length')
  set('temperature', 'temperature')
  set('topP', 'top_p')
  set('minP', 'min_p')
  set('topK', 'top_k')
  set('frequencyPenalty', 'frequency_penalty')
  set('presencePenalty', 'presence_penalty')
  set('repetitionPenalty', 'repetition_penalty')
  if (samplers.streaming === false) params._streaming = false
  return params
}
