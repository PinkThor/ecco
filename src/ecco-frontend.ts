/**
 * Ecco — connection console (drawer tab).
 *
 * Scope: the connection list, per-connection provider ranking, reasoning
 * binding, and sampler ownership. Deliberately does not replace the native
 * Connections drawer — that stays the place for creating connections, keys,
 * OAuth, caching, and every other provider-specific field.
 *
 * Data sources:
 *  - `GET/PUT /api/v1/connections` — profile rows and metadata writes.
 *  - `POST /api/v1/nanogpt/providers/preview` — live provider list per model
 *    (prices, tps, ttft, quantization, availability, promos).
 *  - Backend config (`ecco.json`) for samplers, IDR rate, and usage shape.
 *
 * Provider routing is written into `metadata.nanogpt.model_overrides[model]`
 * so the host's own NanoGPT provider applies it. Samplers cannot go there —
 * they are applied by this extension's interceptor — so they live in config.
 */

import {
  DEFAULT_IDR_RATE,
  DEFAULT_RANK_CONFIG,
  DEFAULT_USAGE,
  allowedAverageCost,
  formatIdr,
  formatTokens,
  formatUsd,
  perMillion,
  sessionCostBand,
  precisionClass,
  quantizationTier,
  rankModels,
  rankProviders,
  toIdr,
  type CostBand,
  type ProviderRow,
  type RankedProvider,
  costBandFromPrice,
} from './pricing'
import {
  DEFAULT_SAMPLERS,
  normalizeConfig,
  promptsFor,
  samplersFor,
  type ConnectionSamplers,
  type EccoConfig,
} from './ecco-config'
import {
  DEFAULT_SELECTION,
  MAX_PROMPT_ITEMS,
  POSITION_LABELS,
  type ConnectionPromptSelection,
  type PromptDelta,
  type PromptPosition,
  type PromptRole,
} from './ecco-prompts'
import {
  ECCO_STYLE,
  append,
  badge,
  button,
  chip,
  clear,
  h,
  numberField,
  section,
  selectField,
  textArea,
  textField,
  toggleRow,
  type Child,
} from './ecco-ui'
import { PICKER_CLEANUP_STYLE, installPickerCleanup } from './picker-cleanup'

const ICON = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l5-5 4 3 6-7 3 3"/><path d="M3 21h18"/><circle cx="8" cy="12" r="1.4"/><circle cx="12" cy="15" r="1.4"/><circle cx="18" cy="8" r="1.4"/></svg>`

const API = '/api/v1'
const REASONING_EFFORTS = ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * The host's own delimited-reasoning defaults. A missing or whitespace-only
 * delimiter is not merely ugly: `resolveReasoningDelimiters` trims it to "",
 * `hasReasoningDelimiters` then reports false, and the parser silently stops
 * extracting reasoning. The guard repairs exactly that condition.
 */
const DEFAULT_REASONING: Record<string, any> = {
  prefix: '<think>\n',
  suffix: '\n',
  autoParse: true,
  apiReasoning: false,
  reasoningEffort: 'auto',
  keepInHistory: 0,
  thinkingDisplay: 'auto',
}

/**
 * Tag names whose wrapped content must never render as ordinary chat text.
 * The host parser covers the first three and unclosed variants; `thought` is
 * the fourth spelling models commonly use. Registration is a safety net for
 * anything that survived parsing, whatever connection settings were active.
 */
const REASONING_TAG_NAMES = ['think', 'thinking', 'reasoning', 'thought'] as const

function hasDelimiter(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * A template that is guaranteed to be parseable. The caller supplies the
 * preference to preserve (apiReasoning, effort, history retention); only the
 * parser fields are enforced.
 */
function enforcedParserSettings(settings: Record<string, any>): Record<string, any> {
  return {
    ...settings,
    prefix: hasDelimiter(settings.prefix) ? settings.prefix : DEFAULT_REASONING.prefix,
    suffix: hasDelimiter(settings.suffix) ? settings.suffix : DEFAULT_REASONING.suffix,
    autoParse: true,
  }
}

interface ConnectionProfile {
  id: string
  name: string
  provider: string
  api_url: string
  model: string
  preset_id: string | null
  is_default: boolean
  has_api_key: boolean
  metadata: Record<string, any>
  updated_at: number
}

interface DiscoveryEntry {
  status: 'idle' | 'loading' | 'ready' | 'error'
  data?: any
  error?: string
  key: string
}

interface SpeedProvider { provider: string; tps: number | null; ttftMs: number | null }

interface SpeedEntry {
  status: 'idle' | 'loading' | 'ready' | 'error'
  autoTps: number | null
  autoTtftMs: number | null
  providers: Map<string, SpeedProvider>
  fetchedAt: number | null
  error?: string
}

interface RankedModel extends ReturnType<typeof rankModels>[number] {
  connection: ConnectionProfile
}

function log(message: string): void {
  try { console.log(`[ecco] ${message}`) } catch { /* ignore */ }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    credentials: 'same-origin',
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    ...init,
  })
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.json())?.error ?? '' } catch { /* ignore */ }
    throw new Error(`${path} → HTTP ${res.status}${detail ? ` (${detail})` : ''}`)
  }
  return res.json() as Promise<T>
}

/** The routing block the host reads for NanoGPT provider selection. */
function routingFor(connection: ConnectionProfile): Record<string, any> {
  const model = connection.model?.trim()
  if (!model) return {}
  return connection.metadata?.nanogpt?.model_overrides?.[model] ?? {}
}

function setRouting(connection: ConnectionProfile, patch: Record<string, any>): Record<string, any> {
  const model = connection.model?.trim()
  const metadata = { ...(connection.metadata ?? {}) }
  const nanogpt = { ...(metadata.nanogpt ?? {}) }
  const overrides = { ...(nanogpt.model_overrides ?? {}) }
  if (model) {
    const next = { ...(overrides[model] ?? {}), ...patch }
    for (const key of Object.keys(next)) {
      const value = next[key]
      if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) delete next[key]
    }
    if (Object.keys(next).length) overrides[model] = next
    else delete overrides[model]
  }
  if (Object.keys(overrides).length) nanogpt.model_overrides = overrides
  else delete nanogpt.model_overrides
  const hasOverride = Object.keys(nanogpt.model_overrides ?? {}).length > 0 || nanogpt.billing_mode === 'paygo'
  if (hasOverride) metadata.nanogpt = nanogpt
  else delete metadata.nanogpt
  return metadata
}

function reasoningSettings(connection: ConnectionProfile): Record<string, any> {
  const bound = connection.metadata?.reasoningBindings?.settings
  if (bound && typeof bound === 'object') return { ...bound }
  return {
    prefix: '<think>\n',
    suffix: '\n',
    autoParse: true,
    apiReasoning: false,
    reasoningEffort: 'auto',
    keepInHistory: 0,
    thinkingDisplay: 'auto',
  }
}

export interface EccoPanelHandle {
  /** Switch the drawer to this tab. */
  activate: () => void
  dispose: () => void
}

/**
 * Follow the effective connection's linked preset.
 *
 * Proofsheet writes `connection.preset_id`; the host's own resolver still owns
 * chat, persona, character and connection bindings. Ask that resolver for the
 * preset this chat will actually assemble with, then make it active so the
 * composer, Loom and the next request agree. A chat's pinned connection wins
 * over the globally selected one, matching generation.
 */
function installPresetFollow(ctx: any): () => void {
  if (!ctx?.state?.get || !ctx.host?.surfaces?.invoke) return () => {}

  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let sequence = 0

  const stateGet = (id: string, fallback: any = null): any => {
    try { return ctx.state.get(id) ?? fallback } catch { return fallback }
  }
  const subscribe = (id: string, handler: () => void): (() => void) => {
    try {
      const off = ctx.state.subscribe(id, handler)
      return typeof off === 'function' ? off : () => {}
    } catch { return () => {} }
  }

  async function chatPin(chatId: string): Promise<string | null> {
    try {
      const res = await fetch(`/api/v1/chats/${encodeURIComponent(chatId)}?messages=false`, {
        credentials: 'same-origin',
      })
      if (!res.ok) return null
      const body = await res.json()
      const id = body?.metadata?.connection_profile_id
      return typeof id === 'string' && id ? id : null
    } catch {
      return null
    }
  }

  async function applyPreset(): Promise<void> {
    const mine = ++sequence
    const active = stateGet('connections.active', {})
    const profiles = stateGet('connections.profiles', [])
    const chat = stateGet('chat.active', {})
    const chatId = typeof chat?.chatId === 'string' ? chat.chatId : null
    const activeId = typeof active?.activeProfileId === 'string' ? active.activeProfileId : null

    let connectionId = activeId
    if (chatId) {
      const pinned = await chatPin(chatId)
      if (mine !== sequence) return
      if (pinned && Array.isArray(profiles) && profiles.some((profile: any) => profile?.id === pinned)) {
        connectionId = pinned
      }
    }
    if (!connectionId || !Array.isArray(profiles)) return

    const connection = profiles.find((profile: any) => profile?.id === connectionId)
    const linked = typeof connection?.preset_id === 'string' ? connection.preset_id.trim() : ''
    if (!linked) return

    let target = linked
    if (chatId) {
      const query = new URLSearchParams({
        preset_id: linked,
        connection_id: connectionId,
      })
      const personaId = stateGet('persona.activeId', null)
      if (typeof personaId === 'string' && personaId) query.set('persona_id', personaId)
      try {
        const res = await fetch(
          `/api/v1/preset-profiles/resolve/${encodeURIComponent(chatId)}?${query.toString()}`,
          { credentials: 'same-origin' },
        )
        if (res.ok) {
          const resolved = await res.json()
          if (typeof resolved?.preset_id === 'string' && resolved.preset_id) target = resolved.preset_id
        }
      } catch {
        // Keep the connection's linked preset when the resolver is unavailable.
      }
    }

    if (disposed || mine !== sequence) return
    const current = stateGet('loom.activePresetId', null)
    if (!target || target === current) return
    await ctx.host.surfaces.invoke(
      { kind: 'entity_action', id: 'switch_preset' },
      { presetId: target },
    )
  }

  function schedule(): void {
    if (disposed || timer !== null) return
    timer = setTimeout(() => {
      timer = null
      void applyPreset().catch(() => {})
    }, 80)
  }

  const offs = [
    subscribe('chat.active', schedule),
    subscribe('connections.active', schedule),
    subscribe('connections.profiles', schedule),
    subscribe('persona.activeId', schedule),
  ]
  schedule()

  return () => {
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    for (const off of offs) {
      try { off() } catch { /* disposal is best-effort */ }
    }
  }
}

export function setupEcco(ctx: any): EccoPanelHandle {
  ctx.dom.addStyle(ECCO_STYLE + PICKER_CLEANUP_STYLE)
  const stopPresetFollow = installPresetFollow(ctx)

  const tab = ctx.ui.registerDrawerTab({
    id: 'ecco',
    title: 'Ecco',
    shortName: 'Ecco',
    iconSvg: ICON,
    headerTitle: 'Ecco',
    description: 'Connection ranks, allowed providers, per-connection samplers and reasoning',
    keywords: ['ecco', 'connection', 'nanogpt', 'provider', 'ranking', 'price', 'idr', 'sampler', 'reasoning', 'rank'],
  })

  // ── State ───────────────────────────────────────────────────────────────
  // Names Proofsheet marks hidden (its attached card lorebooks). The picker
  // cleanup asks for them through the backend because the extension page cannot
  // reach Proofsheet's port directly under the connect-src policy.
  let hiddenSeq = 0
  const pendingHidden = new Map<number, (names: string[]) => void>()
  const fetchProofsheetHidden = (): Promise<string[]> =>
    new Promise((resolve) => {
      const requestId = ++hiddenSeq
      pendingHidden.set(requestId, resolve)
      try {
        ctx.sendToBackend({ type: 'ecco:hidden-books', requestId })
      } catch {
        pendingHidden.delete(requestId)
        resolve([])
        return
      }
      setTimeout(() => {
        if (pendingHidden.delete(requestId)) resolve([])
      }, 5000)
    })
  let config: EccoConfig = normalizeConfig(null)
  const pickerCleanup = installPickerCleanup({
    getSettings: () => ({
      hideLumibooks: config.hideLumibooksInPickers !== false,
      collapseRecentConnections: config.collapseRecentConnections !== false,
    }),
    fetchExtraHidden: fetchProofsheetHidden,
  })
  let connections: ConnectionProfile[] = []
  let activeProfileId: string | null = null
  let search = ''
  const expanded = new Set<string>()
  const discovery = new Map<string, DiscoveryEntry>()
  /**
   * connectionId -> per-provider speed, fetched by the backend.
   *
   * The host route drops `tps`/`ttftMs`, so this arrives separately through the
   * backend's CORS proxy. Keyed by connection rather than model so two
   * connections on the same model cannot disagree.
   */
  const speeds = new Map<string, SpeedEntry>()
  /** connectionId -> ranked providers (stable order from the API). */
  const rankedCache = new Map<string, RankedProvider[]>()
  let modelRankCache: Record<string, number> = {}
  let loadingConnections = false
  let lastError: string | null = null
  let localDirty = false
  let configReceived = false
  let connectionsLoaded = false
  let guardInFlight: Promise<void> | null = null
  let guardResult: string | null = null
  /** The panel is built on first activation, not at extension load. */
  let panelBuilt = false

  const root = h('div', { class: 'ecco-root' })

  // ── Reasoning safety net ────────────────────────────────────────────────
  // The host parser removes reasoning tags when the active connection's
  // settings say so. These interceptors make a stray tag harmless even when
  // that gate is off or a model used a spelling the parser does not know.
  // They only remove the tag wrapper from the rendered body; reasoning the
  // host already extracted is unaffected and stays in its collapsible block.
  const tagInterceptorDisposers: Array<() => void> = []
  for (const tagName of REASONING_TAG_NAMES) {
    try {
      const dispose = ctx.messages?.registerTagInterceptor?.(
        { tagName, removeFromMessage: true },
        () => {},
      )
      if (typeof dispose === 'function') tagInterceptorDisposers.push(dispose)
    } catch { /* older host: the binding guard below still applies */ }
  }

  // ── Config bridge ───────────────────────────────────────────────────────
  /** Serialized shape, used to ignore our own echo and avoid needless re-render. */
  const configSignature = (value: EccoConfig) => JSON.stringify(value)

  function applyIncomingConfig(next: EccoConfig): void {
    const normalized = normalizeConfig(next)
    if (!localDirty && configSignature(normalized) === configSignature(config)) return
    localDirty = false
    config = normalized
    pickerCleanup.refresh()
    recomputeRanks()
    render()
  }

  function mergeLocal(patch: Record<string, any>): void {
    config = normalizeConfig({
      ...config,
      ...patch,
      usage: { ...config.usage, ...(patch.usage ?? {}) },
      rankConfig: {
        ...config.rankConfig,
        ...(patch.rankConfig ?? {}),
        precisionMultipliers: {
          ...config.rankConfig.precisionMultipliers,
          ...(patch.rankConfig?.precisionMultipliers ?? {}),
        },
      },
      ui: { ...config.ui, ...(patch.ui ?? {}) },
      connections: patch.connections ? { ...config.connections, ...patch.connections } : config.connections,
    })
    localDirty = true
    pickerCleanup.refresh()
    recomputeRanks()
  }

  function patchConfig(patch: Record<string, any>): void {
    mergeLocal(patch)
    ctx.sendToBackend({ type: 'ecco:patch', patch })
    render()
  }

  /**
   * Section open-state, persisted in config.
   *
   * The panel re-renders whenever a provider discovery result lands (up to 21
   * in flight at once), and section open state used to live only in the DOM
   * node — so a section you opened snapped shut a moment later. Reading and
   * writing it through config makes the layout hold still.
   */
  function sectionState(id: string, fallback = false): boolean {
    const stored = config.ui.sectionOpen?.[id]
    return typeof stored === 'boolean' ? stored : fallback
  }

  function setSectionState(id: string, open: boolean): void {
    patchConfig({ ui: { ...config.ui, sectionOpen: { ...config.ui.sectionOpen, [id]: open } } })
  }

  const unsubscribeBackend = ctx.onBackendMessage((payload: any) => {
    if (payload?.type === 'ecco:config' && payload.config) {
      configReceived = true
      applyIncomingConfig(payload.config)
      maybeRunGuard()
      return
    }
    if (payload?.type === 'ecco:hidden-books') {
      const resolve = pendingHidden.get(Number(payload.requestId))
      if (resolve) {
        pendingHidden.delete(Number(payload.requestId))
        resolve(Array.isArray(payload.hidden) ? payload.hidden.filter((n: any) => typeof n === 'string') : [])
      }
      return
    }
    if (payload?.type === 'ecco:speed') {
      const connectionId = payload.connectionId
      const data = payload.data
      if (!connectionId || !data) return
      const providers = new Map<string, SpeedProvider>()
      for (const row of Array.isArray(data.providers) ? data.providers : []) {
        if (row?.provider) providers.set(String(row.provider).toLowerCase(), row)
      }
      speeds.set(connectionId, {
        status: data.ok ? 'ready' : 'error',
        autoTps: typeof data.autoTps === 'number' ? data.autoTps : null,
        autoTtftMs: typeof data.autoTtftMs === 'number' ? data.autoTtftMs : null,
        providers,
        fetchedAt: typeof data.fetchedAt === 'number' ? data.fetchedAt : null,
        error: typeof data.error === 'string' ? data.error : undefined,
      })
      render()
    }
  })

  // ── Data loading ────────────────────────────────────────────────────────
  /**
   * Read the ACTIVE connection from the host store.
   *
   * The active profile is a store value persisted as the `activeProfileId`
   * setting. It is not a column on the profile row and it is not `is_default`:
   * picking a connection in the composer picker writes `activeProfileId` and
   * leaves `is_default` alone. This used to read `is_default`, so the panel
   * crowned the seeded "Daily Default" (Gemma) forever while a different
   * connection actually generated. `ctx.connections.getActive()` is the free,
   * shipped projection of the same value.
   *
   * Older hosts without that projection fall back to the DB default, which is
   * wrong but is the only signal they expose.
   *
   * When the host reports `null` it has no selection at all, and its own acting
   * chain (`resolveActingConnectionId`: active → `is_default` → any owned)
   * falls through to the database default. Crowning nothing there would be as
   * wrong as crowning the default while a different connection is selected, so
   * the fallback applies to `null` as well — it mirrors what would generate.
   */
  function syncActiveFromHost(): void {
    const fallback = () => connections.find((c) => c.is_default)?.id ?? connections[0]?.id ?? null
    try {
      const state = ctx.connections?.getActive?.()
      if (state && typeof state === 'object' && 'activeProfileId' in state) {
        activeProfileId = state.activeProfileId ?? fallback()
        return
      }
    } catch { /* older host or disposed bridge: fall through */ }
    activeProfileId = fallback()
  }

  async function loadConnections(): Promise<void> {
    loadingConnections = true
    lastError = null
    render()
    try {
      const page = await api<{ data: ConnectionProfile[]; total: number }>('/connections?limit=500')
      connections = page.data ?? []
      syncActiveFromHost()
      for (const connection of connections) {
        if (connection.provider !== 'nanogpt' || !connection.model?.trim()) continue
        const key = `${connection.id}::${connection.model}`
        const existing = discovery.get(connection.id)
        if (existing?.key === key && existing.status !== 'error') continue
        discovery.set(connection.id, { status: 'idle', key })
      }
    } catch (err: any) {
      lastError = err?.message ?? String(err)
      connections = []
    } finally {
      loadingConnections = false
      connectionsLoaded = true
      render()
      void fillDiscoveries()
      maybeRunGuard()
    }
  }

  /** Fetch provider lists for every NanoGPT connection, at most N at a time. */
  async function fillDiscoveries(): Promise<void> {
    // The host renders every drawer tab's root at boot. Discovery is only
    // useful when the panel has actually been built and can show it.
    if (!panelBuilt) return
    const pending = connections.filter((connection) => {
      if (connection.provider !== 'nanogpt' || !connection.model?.trim()) return false
      const entry = discovery.get(connection.id)
      return !entry || entry.status === 'idle'
    })
    const queue = [...pending]
    let changed = false
    const worker = async () => {
      for (;;) {
        const connection = queue.shift()
        if (!connection) return
        const entry = discovery.get(connection.id)
        if (!entry || entry.status === 'loading') continue
        entry.status = 'loading'
        try {
          const data = await api<any>('/nanogpt/providers/preview', {
            method: 'POST',
            body: JSON.stringify({ connection_id: connection.id, model: connection.model }),
          })
          entry.status = 'ready'
          entry.data = data
        } catch (err: any) {
          entry.status = 'error'
          entry.error = err?.message ?? String(err)
        }
        changed = true
        recomputeRanks()
        render()
      }
    }
    await Promise.all([worker(), worker(), worker()])
    if (changed) recomputeRanks()
  }

  /**
   * Ask the backend for this model's per-provider speed.
   *
   * Fire-and-forget: the columns appear when the answer arrives, and a failure
   * shows the measurement as unknown rather than blocking the panel.
   */
  function requestSpeeds(connection: ConnectionProfile): void {
    const model = connection.model?.trim()
    if (!model) return
    const existing = speeds.get(connection.id)
    if (existing && (existing.status === 'loading' || existing.status === 'ready')) return
    speeds.set(connection.id, {
      status: 'loading', autoTps: null, autoTtftMs: null, providers: new Map(), fetchedAt: null,
    })
    ctx.sendToBackend({ type: 'ecco:speed', connectionId: connection.id, model })
  }

  async function refreshConnection(connection: ConnectionProfile): Promise<void> {
    const entry = discovery.get(connection.id)
    if (entry) entry.status = 'idle'
    await fillDiscoveries()
  }

  // ── Ranking ─────────────────────────────────────────────────────────────
  function allowedFor(connection: ConnectionProfile): string[] {
    const only = routingFor(connection).only
    return Array.isArray(only) ? only : []
  }

  function rankedFor(connection: ConnectionProfile): RankedProvider[] {
    const entry = discovery.get(connection.id)
    if (!entry?.data?.providers) return []
    const rows: ProviderRow[] = entry.data.providers
    return rankProviders(rows, allowedFor(connection), config.rankConfig ?? DEFAULT_RANK_CONFIG, {
      autoTps: entry.data.autoTps,
    })
  }

  function recomputeRanks(): void {
    rankedCache.clear()
    for (const connection of connections) {
      const ranked = rankedFor(connection)
      if (ranked.length) rankedCache.set(connection.id, ranked)
    }
    const entries = connections
      .filter((connection) => connection.provider === 'nanogpt')
      .map((connection) => {
        const ranked = rankedCache.get(connection.id) ?? []
        const average = allowedAverageCost(ranked)
        return {
          connectionId: connection.id,
          model: connection.model,
          averageCost: average,
          rank: null as number | null,
          providerCount: ranked.filter((row) => row.rank !== null).length,
        }
      })
    rankModels(entries)
    modelRankCache = Object.fromEntries(entries.map((entry) => [entry.connectionId, entry.rank ?? -1]))
  }

  function alertsFor(connection: ConnectionProfile): RankedProvider[] {
    const ranked = rankedCache.get(connection.id) ?? []
    const allowed = new Set(allowedFor(connection))
    const ignored = config.connections[connection.id]?.ignoredPromos ?? {}
    const now = Date.now()
    return ranked.filter((row) => {
      if (row.provider in ignored && (ignored[row.provider] ?? 0) > now) return false
      if (allowed.has(row.provider) || row.available === false) return false
      return row.promo || row.cheaperThanAllowed
    })
  }

  // ── Writes ──────────────────────────────────────────────────────────────
  async function saveConnectionMetadata(connection: ConnectionProfile, metadata: Record<string, any>): Promise<void> {
    try {
      const updated = await api<ConnectionProfile>(`/connections/${connection.id}`, {
        method: 'PUT',
        body: JSON.stringify({ metadata }),
      })
      const index = connections.findIndex((item) => item.id === connection.id)
      if (index >= 0) connections[index] = { ...connections[index], ...updated, metadata: updated.metadata ?? metadata }
      recomputeRanks()
      render()
    } catch (err: any) {
      ctx.toast?.error?.(`Could not save connection: ${err?.message ?? err}`)
    }
  }

  // ── Reasoning guard ─────────────────────────────────────────────────────
  /**
   * What an unbound connection would inherit today: the user's saved unbound
   * preference, not the active connection's binding. Copying the active
   * binding would silently import its apiReasoning/effort too; the guard only
   * repairs parser fields.
   */
  async function guardTemplate(): Promise<Record<string, any>> {
    try {
      const row = await api<{ value?: Record<string, any> }>('/settings/unboundReasoningSettings')
      if (row?.value && typeof row.value === 'object') {
        return enforcedParserSettings({ ...DEFAULT_REASONING, ...row.value })
      }
    } catch { /* no unbound preference saved yet */ }
    return enforcedParserSettings({ ...DEFAULT_REASONING })
  }

  /**
   * The settings the guard would write, or null when this connection is fine.
   *
   * Missing binding: copy the template so the connection no longer falls back
   * to a preference whose autoParse may be off.
   * Existing binding: repair only unusable delimiters or a missing autoParse.
   * An explicit autoParse:false is a real choice (subq's `<plan>` binding), so
   * it is never flipped.
   */
  function guardSettingsFor(
    connection: ConnectionProfile,
    template: Record<string, any>,
  ): Record<string, any> | null {
    const settings = connection.metadata?.reasoningBindings?.settings
    if (!settings || typeof settings !== 'object') return { ...template }
    const next: Record<string, any> = { ...settings }
    let changed = false
    if (!hasDelimiter(next.prefix)) { next.prefix = template.prefix; changed = true }
    if (!hasDelimiter(next.suffix)) { next.suffix = template.suffix; changed = true }
    if (typeof next.autoParse !== 'boolean') { next.autoParse = true; changed = true }
    return changed ? next : null
  }

  async function runReasoningGuard(force = false): Promise<void> {
    if (config.reasoningGuard === false && !force) return
    if (guardInFlight) return guardInFlight
    const run = async () => {
      const template = await guardTemplate()
      let repaired = 0
      for (const connection of [...connections]) {
        const settings = guardSettingsFor(connection, template)
        if (!settings) continue
        const metadata = {
          ...(connection.metadata ?? {}),
          reasoningBindings: {
            ...(connection.metadata?.reasoningBindings ?? {}),
            settings,
          },
        }
        try {
          const updated = await api<ConnectionProfile>(`/connections/${connection.id}`, {
            method: 'PUT',
            body: JSON.stringify({ metadata }),
          })
          const index = connections.findIndex((item) => item.id === connection.id)
          if (index >= 0) {
            connections[index] = {
              ...connections[index],
              ...updated,
              metadata: updated.metadata ?? metadata,
            }
          }
          repaired += 1
        } catch (err: any) {
          log(`reasoning guard skipped ${connection.name}: ${err?.message ?? err}`)
        }
      }
      guardResult = repaired
        ? `${repaired} connection${repaired === 1 ? '' : 's'} repaired`
        : 'all connections already have a working parser binding'
      render()
    }
    guardInFlight = run().finally(() => { guardInFlight = null })
    return guardInFlight
  }

  /** Run only after both the saved config and the connection list are known. */
  function maybeRunGuard(): void {
    if (!configReceived || !connectionsLoaded || config.reasoningGuard === false) return
    void runReasoningGuard()
  }

  function updateRouting(connection: ConnectionProfile, patch: Record<string, any>): void {
    void saveConnectionMetadata(connection, setRouting(connection, patch))
  }

  /**
   * Return this model to NanoGPT's automatic routing.
   *
   * Auto only applies when the request carries no provider controls, so this
   * deletes the override rather than writing `sort: "auto"` — a `provider`
   * object of any kind makes NanoGPT treat the request as an explicit
   * selection and bill it as pay-as-you-go at a resolved provider's price.
   */
  function clearRouting(connection: ConnectionProfile): void {
    const model = connection.model?.trim()
    if (!model) return
    const metadata = { ...(connection.metadata ?? {}) }
    const nanogpt = { ...(metadata.nanogpt ?? {}) }
    const overrides = { ...(nanogpt.model_overrides ?? {}) }
    delete overrides[model]
    if (Object.keys(overrides).length) nanogpt.model_overrides = overrides
    else delete nanogpt.model_overrides
    if (Object.keys(nanogpt.model_overrides ?? {}).length || nanogpt.billing_mode === 'paygo') metadata.nanogpt = nanogpt
    else delete metadata.nanogpt
    void saveConnectionMetadata(connection, metadata)
  }

  function toggleListEntry(connection: ConnectionProfile, key: 'only' | 'ignore' | 'order', provider: string): void {
    const current = routingFor(connection)[key]
    const list = Array.isArray(current) ? [...current] : []
    const index = list.indexOf(provider)
    if (index >= 0) list.splice(index, 1)
    else list.push(provider)
    updateRouting(connection, { [key]: list })
  }

  function setSamplers(connectionId: string, samplers: ConnectionSamplers): void {
    patchConfig({
      connections: {
        ...config.connections,
        [connectionId]: { ...(config.connections[connectionId] ?? { ignoredPromos: {} }), samplers },
      },
    })
  }

  function ignoreForToday(connection: ConnectionProfile, provider: string): void {
    const end = new Date()
    end.setHours(23, 59, 59, 999)
    const existing = config.connections[connection.id] ?? { samplers: DEFAULT_SAMPLERS, ignoredPromos: {} }
    patchConfig({
      connections: {
        ...config.connections,
        [connection.id]: { ...existing, ignoredPromos: { ...existing.ignoredPromos, [provider]: end.getTime() } },
      },
    })
  }

  function setReasoning(connection: ConnectionProfile, patch: Record<string, any>): void {
    const settings = { ...reasoningSettings(connection), ...patch }
    const metadata = {
      ...(connection.metadata ?? {}),
      reasoningBindings: { ...(connection.metadata?.reasoningBindings ?? {}), settings },
    }
    void saveConnectionMetadata(connection, metadata)
  }

  // ── Render: header ──────────────────────────────────────────────────────
  /** Where the Rank on/off button lives, so its label can be updated in place. */
  let rankButton: HTMLButtonElement | null = null

  function renderToolbar(): HTMLElement {
    if (!searchInput) {
      searchInput = h('input', {
        class: 'ecco-input ecco-search',
        type: 'search',
        placeholder: 'Filter connections, models, providers…',
        value: search,
      }) as HTMLInputElement
      searchInput.addEventListener('input', () => {
        search = searchInput!.value
        renderList()
      })
    }
    rankButton = h('button', {
      class: `ecco-btn ecco-btn-sm ${config.ui.showRank ? 'ecco-on' : ''}`,
      type: 'button',
      title: 'Show or hide the model price rank in each connection row',
      text: config.ui.showRank ? 'Rank on' : 'Rank off',
      onClick: () => {
        patchConfig({ ui: { ...config.ui, showRank: !config.ui.showRank } })
      },
    }) as HTMLButtonElement

    return h('div', { class: 'ecco-toolbar' },
      searchInput,
      button('Reload', () => { discovery.clear(); rankedCache.clear(); void loadConnections() }, { variant: 'small' }),
      button('Refresh providers', () => {
        for (const entry of discovery.values()) entry.status = 'idle'
        void fillDiscoveries()
      }, { variant: 'small', title: 'Re-fetch every NanoGPT provider list' }),
      rankButton,
    )
  }

  // ── Render: provider alerts ─────────────────────────────────────────────
  function renderAlerts(connection: ConnectionProfile): HTMLElement | null {
    const alerts = alertsFor(connection)
    if (!alerts.length) return null
    const rows = alerts
      .slice(0, 6)
      .map((row) => h('div', { class: 'ecco-inline' },
        h('span', { class: 'ecco-name', text: row.displayName || row.provider }),
        row.promo ? badge(`promo ${row.promoDiscountPct}%`, 'warn') : null,
        row.cheaperThanAllowed ? badge('cheaper', 'good') : null,
        row.cost ? h('span', { class: 'ecco-cost ecco-sub', text: formatIdr(row.cost.typ, config.idrRate), title: `Typical session · ${formatUsd(row.cost.typ)}` }) : null,
        h('span', { style: 'flex:1' }),
        button('Allow', () => toggleListEntry(connection, 'only', row.provider), { variant: 'small' }),
        button('Ignore today', () => ignoreForToday(connection, row.provider), { variant: 'small', title: 'Hide this suggestion until midnight' }),
      ))
    const sectionId = `alerts:${connection.id}`
    return section(`Cheaper / promo providers (${alerts.length})`, rows, {
      hint: 'not in your allowed list',
      id: sectionId,
      open: sectionState(sectionId, true),
      onToggle: (open) => setSectionState(sectionId, open),
    })
  }

  // ── Render: provider table ──────────────────────────────────────────────

  /**
   * NanoGPT's automatic route, as a comparable row.
   *
   * "Auto" is not an upstream provider. It is the path taken when a request
   * carries no provider controls at all, and NanoGPT bills it at the model's
   * `defaultPrice` rather than at any provider's price. That distinction is
   * exactly why the same model sometimes shows two different numbers: Auto is
   * a billing mode, not a quote from the pool.
   *
   * Returns null when the payload has no usable default price.
   */
  function autoRouteFor(connection: ConnectionProfile): {
    price: { inputPer1kTokens: number; outputPer1kTokens: number; cacheReadInputPer1kTokens?: number }
    cost: CostBand | null
    /** Position of Auto among every priced provider, 1 = cheapest. */
    rank: number | null
    providerCount: number
    kept: boolean
  } | null {
    const entry = discovery.get(connection.id)
    const raw = entry?.data?.defaultPrice
    if (!raw || typeof raw.inputPer1kTokens !== 'number' || typeof raw.outputPer1kTokens !== 'number') return null
    const price = {
      inputPer1kTokens: raw.inputPer1kTokens,
      outputPer1kTokens: raw.outputPer1kTokens,
      cacheReadInputPer1kTokens: typeof raw.cacheReadInputPer1kTokens === 'number'
        ? raw.cacheReadInputPer1kTokens
        : undefined,
    }
    const cost = costBandFromPrice(price, config.rankConfig ?? DEFAULT_RANK_CONFIG)
    const typ = cost?.typ ?? null
    const priced = (entry?.data?.providers ?? []).filter((row: ProviderRow) => {
      const eff = row.effectivePricing?.effective_price ?? row.pricing
      return typeof eff?.inputPer1kTokens === 'number'
    })
    let rank: number | null = null
    if (typ !== null && priced.length) {
      const all = priced
        .map((row: ProviderRow) => sessionCostBand(row, config.rankConfig ?? DEFAULT_RANK_CONFIG)?.typ ?? Number.POSITIVE_INFINITY)
        .filter((value: number) => Number.isFinite(value))
      if (all.length) {
        // Auto's own cost counts as a candidate, so "1 of N+1" means Auto is
        // genuinely the cheapest option available for this model.
        rank = all.filter((value: number) => value < typ).length + 1
      }
    }
    const routing = routingFor(connection)
    const kept = !routing.only && !routing.ignore && !routing.order && !routing.sort && routing.allow_fallbacks !== false
    return { price, cost, rank, providerCount: priced.length, kept }
  }

  function renderProviderTable(connection: ConnectionProfile): HTMLElement {
    const entry = discovery.get(connection.id)
    if (!entry || entry.status === 'loading' || entry.status === 'idle') {
      return h('div', { class: 'ecco-empty', text: 'Loading providers…' })
    }
    if (entry.status === 'error') {
      return h('div', { class: 'ecco-error', text: `Provider list unavailable: ${entry.error ?? 'unknown error'}` })
    }
    const data = entry.data
    if (!data?.providers?.length) {
      return h('div', { class: 'ecco-empty', text: 'No provider list for this model.' })
    }

    const ranked = rankedCache.get(connection.id) ?? rankedFor(connection)
    const allowList = allowedFor(connection)
    const allowed = new Set(allowList)
    const hasAllowList = allowList.length > 0
    const excluded = new Set(Array.isArray(routingFor(connection).ignore) ? routingFor(connection).ignore : [])
    const showUnavailable = config.ui.showUnavailable
    const visible = ranked.filter((row) => showUnavailable || row.available !== false)

    // Speed does not arrive with the host's provider payload (that route maps
    // only provider/displayName/available/pricing/effectivePricing/
    // quantization). It is fetched separately by the backend through the CORS
    // proxy and joined to the rows here by provider id.
    const speed = speeds.get(connection.id)
    const speedFor = (provider: string): SpeedProvider | undefined =>
      speed?.providers.get(String(provider).toLowerCase())
    const speedReady = speed?.status === 'ready'
    const hasAnySpeed = speedReady && [...(speed?.providers.values() ?? [])]
      .some((row) => typeof row.tps === 'number' || typeof row.ttftMs === 'number')
    // One measurement column: throughput is the number you choose on, and TTFT
    // rides along in the same cell rather than costing a second column.
    const showSpeed = hasAnySpeed

    const sortBy = config.ui.sortBy
    const sortAsc = config.ui.sortDir !== 'desc'

    /**
     * Ascending comparator for each column key.
     *
     * NaN is used as the missing-value marker on purpose: a NaN comparison
     * makes `Array.prototype.sort` fall back to natural order (the API's
     * rank-degraded order), which is exactly the behaviour we want for rows
     * that have no measurement. Feeding Infinity through the descending
     * multiplier instead would put every unknown row first when reversed.
     */
    const pricePerMillion = (row: RankedProvider, kind: 'in' | 'out'): number => {
      const price = row.effectivePricing?.effective_price ?? row.pricing
      const per1k = kind === 'in' ? price?.inputPer1kTokens : price?.outputPer1kTokens
      const value = perMillion(typeof per1k === 'number' ? per1k : null)
      return typeof value === 'number' ? value : NaN
    }
    const comparators: Record<string, (a: RankedProvider, b: RankedProvider) => number> = {
      name: (a, b) => (a.displayName || a.provider).localeCompare(b.displayName || b.provider),
      in: (a, b) => pricePerMillion(a, 'in') - pricePerMillion(b, 'in'),
      out: (a, b) => pricePerMillion(a, 'out') - pricePerMillion(b, 'out'),
      session: (a, b) => (a.cost?.typ ?? NaN) - (b.cost?.typ ?? NaN),
      speed: (a, b) => (speedFor(a.provider)?.tps ?? NaN) - (speedFor(b.provider)?.tps ?? NaN),
      rank: (a, b) => {
        const ra = a.rank ?? Number.POSITIVE_INFINITY
        const rb = b.rank ?? Number.POSITIVE_INFINITY
        return ra !== rb ? ra - rb : (a.cost?.typ ?? NaN) - (b.cost?.typ ?? NaN)
      },
    }
    const compare = comparators[sortBy] ?? comparators.rank
    const sorted = [...visible].sort((a, b) => {
      const cmp = compare(a, b)
      if (Number.isNaN(cmp)) return 0
      return sortAsc ? cmp : -cmp
    })

    // Clicking the active column flips direction; clicking another column
    // switches to it ascending. Two columns sharing one key used to show the
    // active caret on all of them at once, which read as "all three are
    // sorted", so every column owns exactly one key.
    /** Same column again flips direction; a new column starts ascending. */
    const applySort = (key: string) => {
      const nextDir = sortBy === key && sortAsc ? 'desc' : 'asc'
      patchConfig({ ui: { ...config.ui, sortBy: key, sortDir: nextDir } })
    }

    /**
     * The input/output prices share one column, so their header needs four
     * sort states instead of the usual two: in ▲ → in ▼ → out ▲ → out ▼.
     * `sortBy` still stores `in` / `out` separately, which keeps the persisted
     * config (and the connection-list sort) unchanged.
     */
    const priceSortStates: Array<{ key: 'in' | 'out'; dir: 'asc' | 'desc' }> = [
      { key: 'in', dir: 'asc' },
      { key: 'in', dir: 'desc' },
      { key: 'out', dir: 'asc' },
      { key: 'out', dir: 'desc' },
    ]
    const priceSortIndex = priceSortStates.findIndex(
      (state) => state.key === sortBy && state.dir === (sortAsc ? 'asc' : 'desc'),
    )
    const priceSortActive = priceSortIndex >= 0
    const cyclePriceSort = () => {
      const next = priceSortStates[(priceSortIndex + 1) % priceSortStates.length]
      patchConfig({ ui: { ...config.ui, sortBy: next.key, sortDir: next.dir } })
    }

    const sortHeader = (
      label: string,
      cls: string,
      active: boolean,
      dirAsc: boolean,
      onSort: () => void,
      hint: string,
      tag?: string,
    ) => {
      // Built as an explicit list and spread: passing `[a, b]` as one child
      // makes append() stringify the array into "[object HTMLSpanElement]".
      const marks: Child[] = active
        ? [
          h('span', { class: 'ecco-th-dir', text: dirAsc ? '▲' : '▼' }),
          // The letter says which half of the combined column is sorted.
          tag ? h('span', { class: 'ecco-th-tag', text: tag }) : null,
        ]
        : []
      return h('th', {
        class: `${cls} ecco-th-sort ${active ? 'ecco-th-active' : ''}`.trim(),
        title: active ? `${hint}, ${dirAsc ? 'ascending' : 'descending'} — click to cycle` : `Click to sort by ${hint}`,
        role: 'button',
        tabindex: '0',
        'aria-sort': active ? (dirAsc ? 'ascending' : 'descending') : 'none',
        onClick: onSort,
        onKeydown: (event: KeyboardEvent) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          onSort()
        },
      }, h('span', { class: 'ecco-th-label', text: label }), ...marks)
    }

    const header = (label: string, key?: string, cls = '') => {
      if (!key) return h('th', { class: cls, text: label })
      return sortHeader(label, cls, sortBy === key, sortAsc, () => applySort(key), label.toLowerCase())
    }

    /**
     * The Auto row.
     *
     * Pinned above the provider rows instead of being sorted among them: it is
     * the baseline you compare against, so it must not disappear off the bottom
     * when a model has 50 providers. It is not a provider — clicking it clears
     * this model's routing overrides so NanoGPT goes back to its own default,
     * which is the only thing that actually makes a request "Auto" again.
     */
    const auto = autoRouteFor(connection)
    const autoRow = auto
      ? h('tr', {
        class: `ecco-auto-row${auto.kept ? ' ecco-auto-on' : ' ecco-auto-off'}`,
        title: auto.kept
          ? 'This model uses NanoGPT automatic routing, billed at the default price'
          : 'Unavailable: the routing controls below override automatic routing. Clear them to use Auto.',
      },
        h('td', null,
          h('span', { class: 'ecco-prov' },
            h('span', { class: 'ecco-auto-name', text: 'Auto' }),
          ),
        ),
        h('td', {
          class: 'ecco-sub',
          text: auto.rank === null ? '—' : auto.rank === 1 ? 'cheapest' : `#${auto.rank}/${auto.providerCount + 1}`,
          title: auto.rank === null
            ? 'No priced providers to compare against'
            : `Auto is position ${auto.rank} of ${auto.providerCount + 1} by this session's cost ` +
              `(${auto.providerCount} priced providers + Auto)`,
        }),
        h('td', { class: 'ecco-right ecco-price-pair' },
          h('span', { text: money(perMillion(auto.price.inputPer1kTokens)) }),
          h('span', { class: 'ecco-price-sep', text: '/' }),
          h('span', { text: money(perMillion(auto.price.outputPer1kTokens)) }),
        ),
        h('td', { class: 'ecco-right ecco-cost', text: auto.cost ? formatIdr(auto.cost.typ, config.idrRate) : '—' }),
        showSpeed
          ? speedCell(
            speed && (speed.autoTps !== null || speed.autoTtftMs !== null)
              ? { provider: 'auto', tps: speed.autoTps, ttftMs: speed.autoTtftMs }
              : undefined,
            'Auto is a blended route, so this is NanoGPT\'s own aggregate for it',
          )
          : null,
        h('td', { class: 'ecco-sub', text: '—', title: 'Auto may route to any quantization' }),
        h('td', {
          class: 'ecco-state-cell',
          title: auto.kept
            ? 'No routing controls are set, so this model is billed at the default price'
            : 'Restore automatic routing by removing every routing control for this model',
        }, auto.kept ? badge('on', 'good') : badge('set', 'warn')),
        h('td', { class: 'ecco-actions-cell' },
          h('span', { class: 'ecco-actions' },
            button('⟲', () => clearRouting(connection), {
              variant: 'small',
              width: 24,
              disabled: auto.kept,
              title: auto.kept
                ? 'Already using automatic routing'
                : 'Clear this model\'s provider controls and go back to automatic routing',
              ariaLabel: 'Restore automatic routing',
            }),
          ),
        ),
      )
      : null

    const table = h('table', { class: 'ecco-table' },
      h('thead', null, h('tr', null,
        header('Provider', 'name'),
        // Score has no column of its own rank anymore, so it doubles as the
        // way back to rank order after sorting by price.
        sortHeader('Score', '', sortBy === 'rank', sortAsc, () => applySort('rank'), 'score / rank'),
        sortHeader(
          'IN/OUT $/1M',
          'ecco-right',
          priceSortActive,
          sortAsc,
          cyclePriceSort,
          'input and output price',
          priceSortActive ? (sortBy === 'in' ? 'in' : 'out') : undefined,
        ),
        // The row still shows IDR for one typical session; the USD figure was
        // one column of pure duplication, so it is gone.
        header('IDR', 'session', 'ecco-right'),
        showSpeed ? header('Tok/s', 'speed', 'ecco-right') : null,
        header('Quant'),
        header('State'),
        header(''),
      )),
      h('tbody', null, autoRow, ...sorted.map((row) => {
        const isAllowed = allowedSetHas(allowed, row.provider)
        const isExcluded = excluded.has(row.provider)
        // "unknown" is a real value from the API but it is long and tells you
        // nothing; "?" is the same fact in one glyph, which keeps the column
        // narrow enough to leave the drawer width to the prices.
        const quant = row.quantization && row.quantization !== 'unknown' ? row.quantization : '?'
        const cls = row.available === false ? 'ecco-na' : (isAllowed ? '' : 'ecco-dim')
        const quantTier = quantizationTier(row.quantization).toLowerCase()
        const price = row.effectivePricing?.effective_price ?? row.pricing
        return h('tr', {
          class: `${cls} ecco-${quantTier}`.trim(),
          title: row.available === false ? 'Provider reports itself unavailable right now' : undefined,
        },
          h('td', null,
            h('span', { class: 'ecco-prov' },
              h('span', { text: row.displayName || row.provider }),
              row.promo ? badge(`promo ${row.promoDiscountPct}%`, 'warn') : null,
            ),
          ),
          h('td', {
            class: 'ecco-sub',
            text: scoreLabel(row),
            // The "#" column is gone, so the row rank lives here instead of
            // costing a whole column of drawer width.
            title: [
              row.rank === null ? 'Unranked' : `Rank #${row.rank} of the allowed providers`,
              '~ = precision-adjusted score',
            ].join(' · '),
          }),
          // One cell, two prices: input then output, both per 1M tokens.
          h('td', { class: 'ecco-right ecco-price-pair' },
            h('span', { text: money(perMillion(price?.inputPer1kTokens)) }),
            h('span', { class: 'ecco-price-sep', text: '/' }),
            h('span', { text: money(perMillion(price?.outputPer1kTokens)) }),
          ),
          h('td', { class: 'ecco-right ecco-cost', text: row.cost ? formatIdr(row.cost.typ, config.idrRate) : '—' }),
          showSpeed ? speedCell(speedFor(row.provider)) : null,
          h('td', {
            class: 'ecco-sub',
            text: quant,
            title: quant === '?'
              ? `Precision unknown — rank multiplier ×${row.precisionMult.toFixed(2)} · row tint neutral`
              : `Precision ${quant} — rank multiplier ×${row.precisionMult.toFixed(2)} · higher precision, greener row`,
          }),
          h('td', {
            class: 'ecco-state-cell',
            title: row.available === false
              ? 'Provider reports itself unavailable right now'
              : isExcluded
                ? 'Excluded from routing for this model'
                : isAllowed
                  ? (hasAllowList ? 'In the allowed list' : 'Eligible — no allow-list set')
                  : 'Not allowed (an allow-list is in effect)',
          },
            row.available === false
              ? badge('down', 'muted')
              : isExcluded
                ? badge('excl', 'warn')
                : isAllowed
                  // With no allow-list every provider is eligible, so labelling
                  // all of them ALLOWED implied a choice that was never made.
                  ? badge(hasAllowList ? 'allow' : 'elig', 'good')
                  : badge('off', 'muted'),
          ),
          h('td', { class: 'ecco-actions-cell' },
            h('span', { class: 'ecco-actions' },
              // Glyph buttons: word labels ("Allow ✓"/"Excl ✓") both shifted
              // the row under the cursor and pushed the table past the
              // drawer width, clipping this very column. Fixed square size
              // plus a tooltip keeps it stable and readable. The alerts block
              // below still spells both actions out in words.
              button(isAllowed ? '✓' : '+', () => toggleListEntry(connection, 'only', row.provider), {
                variant: 'small',
                title: isAllowed
                  ? `Allowed — click to remove ${row.displayName || row.provider} from the allow-list`
                  : `Allow only ${row.displayName || row.provider} for this model`,
                width: 24,
                active: isAllowed,
                ariaLabel: isAllowed ? 'Remove from allowed list' : 'Add to allowed list',
              }),
              button(isExcluded ? '✕' : '⊘', () => toggleListEntry(connection, 'ignore', row.provider), {
                variant: 'small',
                title: isExcluded
                  ? `Excluded — click to unblock ${row.displayName || row.provider}`
                  : `Exclude ${row.displayName || row.provider} for this model`,
                width: 24,
                active: isExcluded,
                ariaLabel: isExcluded ? 'Remove from excluded list' : 'Add to excluded list',
              }),
            ),
          ),
        )
      })),
    )

    const footer = h('div', { class: 'ecco-inline ecco-sub' },
      h('span', { text: `${ranked.filter((row) => row.available !== false).length} available` }),
      h('span', { text: '·' }),
      h('span', { text: `${ranked.filter((row) => row.available === false).length} unavailable` }),
      h('span', { text: '·' }),
      h('span', {
        text: hasAllowList ? `${allowed.size} allowed` : 'no allow-list — all eligible',
        title: hasAllowList
          ? 'Only providers in your allowed list are ranked.'
          : 'Nothing is restricted yet. Use Allow on a row to restrict this model.',
      }),
      h('span', { style: 'flex:1' }),
      toggleRow('Show unavailable', showUnavailable, (next) => patchConfig({ ui: { ...config.ui, showUnavailable: next } })),
    )

    return h('div', { style: 'display:flex;flex-direction:column;gap:6px' },
      h('div', { class: 'ecco-table-wrap' }, table),
      footer,
    )
  }

  function allowedSetHas(set: Set<string>, provider: string): boolean {
    // An empty allow-list means "no restriction", not "nothing allowed".
    return set.size === 0 ? true : set.has(provider)
  }

  function scoreLabel(row: RankedProvider): string {
    if (row.score === null) return '—'
    const parts = [row.score.toFixed(2)]
    // "adj" spelled out ate horizontal space for a two-word hint; "~" marks the
    // same thing (competence was adjusted by the precision multiplier) and the
    // cell still carries it in its title.
    if (row.competence !== null && Math.abs(row.competence - row.score) > 0.005) parts.push('~')
    return parts.join(' ')
  }

  /**
   * One cell: throughput, with time-to-first-token beneath it as a lighter
   * second line. `null` measurements render as a dash — NanoGPT only reports
   * these for roughly half of its providers, so an empty cell is normal, not a
   * fault. The tooltip says which.
   */
  function speedCell(entry: SpeedProvider | undefined, note?: string): HTMLElement {
    const tps = typeof entry?.tps === 'number' ? entry.tps : null
    const ttft = typeof entry?.ttftMs === 'number' ? entry.ttftMs : null
    if (tps === null && ttft === null) {
      return h('td', {
        class: 'ecco-right ecco-sub',
        text: '—',
        title: note ?? 'NanoGPT publishes no measurement for this provider',
      })
    }
    return h('td', {
      class: 'ecco-right ecco-speed',
      title: [
        note,
        tps !== null ? `${tps.toFixed(0)} tokens/sec (recent average)` : null,
        ttft !== null ? `${(ttft / 1000).toFixed(2)}s to first token` : null,
      ].filter(Boolean).join(' · '),
    },
      h('span', { class: 'ecco-speed-tps', text: tps !== null ? tps.toFixed(0) : '—' }),
      ttft !== null ? h('span', { class: 'ecco-speed-ttft', text: `${(ttft / 1000).toFixed(2)}s` }) : null,
    )
  }

  function money(value: number | null): string {
    if (value === null) return '—'
    // Shared by both halves of the IN/OUT cell, so it has to stay short: four
    // decimals under a cent, three above it, trailing zeros trimmed.
    const text = value < 0.01 ? value.toFixed(4) : value.toFixed(3)
    return `$${text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')}`
  }

  // ── Render: provider routing (allowed/excluded/fallback) ────────────────
  function renderRouting(connection: ConnectionProfile): HTMLElement {
    const entry = discovery.get(connection.id)
    const providers: string[] = (entry?.data?.providers ?? []).map((row: any) => row.provider)
    const labelFor = (provider: string) => {
      const row = (entry?.data?.providers ?? []).find((item: any) => item.provider === provider)
      return row?.displayName || provider
    }
    const routing = routingFor(connection)
    const allowed: string[] = Array.isArray(routing.only) ? routing.only : []
    const excluded: string[] = Array.isArray(routing.ignore) ? routing.ignore : []
    const order: string[] = Array.isArray(routing.order) ? routing.order : []

    const chipList = (
      values: string[],
      key: 'only' | 'ignore' | 'order',
      tone: 'muted' | 'warn' | 'good',
      emptyText: string,
      pool: string[],
    ) => {
      const box = h('div', { class: 'ecco-chips' })
      if (!values.length) box.append(h('span', { class: 'ecco-hint', text: emptyText }))
      for (const value of values) {
        box.append(chip(labelFor(value), { tone, title: value, onRemove: () => toggleListEntry(connection, key, value) }))
      }
      const candidates = pool.filter((provider) => !values.includes(provider))
      if (candidates.length) {
        const select = h('select', { class: 'ecco-input ecco-select', style: 'padding:2px 5px;font-size:10.5px' }) as HTMLSelectElement
        select.append(h('option', { value: '', text: '+ add' }) as HTMLOptionElement)
        for (const provider of candidates) {
          select.append(h('option', { value: provider, text: labelFor(provider) }) as HTMLOptionElement)
        }
        select.addEventListener('change', () => {
          if (!select.value) return
          const next = [...values, select.value]
          updateRouting(connection, { [key]: next })
        })
        box.append(select)
      }
      return box
    }

    const fallbackEnabled = routing.allow_fallbacks !== false
    const pools = providers
    const routingId = `routing:${connection.id}`
    const orderId = `order:${connection.id}`

    return section('Provider routing', [
      h('div', { class: 'ecco-field' },
        h('span', { class: 'ecco-field-label', text: 'Allowed (only these)' }),
        chipList(allowed, 'only', 'good', 'No restriction — every available provider is eligible.', pools),
      ),
      h('div', { class: 'ecco-field' },
        h('span', { class: 'ecco-field-label', text: 'Excluded (never)' }),
        chipList(excluded, 'ignore', 'warn', 'Nothing excluded.', pools),
      ),
      toggleRow('Allow provider fallbacks', fallbackEnabled,
        (next) => updateRouting(connection, { allow_fallbacks: next ? undefined : false }),
        'When off, a failed allowed provider fails the request instead of failing over.'),
      section('Preferred order (soft)', [
        chipList(order, 'order', 'muted', 'No preferred order — routing picks by your sort goal.', pools),
        h('p', { class: 'ecco-hint', text: 'Preferred providers aim to be tried first, but they never override the allowed list.' }),
      ], {
        id: orderId,
        open: sectionState(orderId, false),
        onToggle: (open) => setSectionState(orderId, open),
      }),
    ], {
      hint: `${allowed.length} allowed · ${excluded.length} excluded`,
      id: routingId,
      open: sectionState(routingId, false),
      onToggle: (open) => setSectionState(routingId, open),
    })
  }

  // ── Render: samplers ────────────────────────────────────────────────────
  function renderSamplers(connection: ConnectionProfile): HTMLElement {
    const samplers = samplersFor(config, connection.id)
    const set = (patch: Partial<ConnectionSamplers>) => setSamplers(connection.id, { ...samplers, ...patch })
    const excludedProviders = config.samplerExcludedProviders ?? []
    const excluded = excludedProviders.some((entry) => entry.toLowerCase() === connection.provider.toLowerCase())
    if (excluded) {
      const excludedId = `samplers:${connection.id}`
      return section('Samplers', [
        h('p', { class: 'ecco-warn', text: `${connection.provider} publishes fixed sampler constraints, so per-connection samplers are not applied to it. Its preset keeps control.` }),
        h('p', { class: 'ecco-hint', text: `Excluded providers: ${excludedProviders.join(', ') || 'none'}. Adjust this list under Tuning.` }),
      ], {
        hint: 'provider excluded',
        id: excludedId,
        open: sectionState(excludedId, false),
        onToggle: (open) => setSectionState(excludedId, open),
      })
    }
    const body: Child[] = [
      toggleRow('Use these samplers for this connection', samplers.enabled,
        (next) => set({ enabled: next }),
        'On: these values override the preset at generation time. Off: the preset stays in charge.'),
      h('div', { class: 'ecco-grid' },
        numberField('Max response', samplers.maxTokens, (v) => set({ maxTokens: v }), { min: 1, max: 1_000_000, step: 1, suffix: 'tok' }),
        numberField('Context size', samplers.contextSize, (v) => set({ contextSize: v }), { min: 1024, max: 4_194_304, step: 1024, suffix: 'tok' }),
        numberField('Temperature', samplers.temperature, (v) => set({ temperature: v }), { min: 0, max: 2, step: 0.01 }),
        numberField('Top P', samplers.topP, (v) => set({ topP: v }), { min: 0, max: 1, step: 0.01 }),
        numberField('Top K', samplers.topK, (v) => set({ topK: v }), { min: 0, max: 1000, step: 1 }),
        numberField('Min P', samplers.minP, (v) => set({ minP: v }), { min: 0, max: 1, step: 0.01 }),
        numberField('Freq penalty', samplers.frequencyPenalty, (v) => set({ frequencyPenalty: v }), { min: 0, max: 2, step: 0.01 }),
        numberField('Pres penalty', samplers.presencePenalty, (v) => set({ presencePenalty: v }), { min: 0, max: 2, step: 0.01 }),
        numberField('Rep penalty', samplers.repetitionPenalty, (v) => set({ repetitionPenalty: v }), { min: 0, max: 2, step: 0.01 }),
      ),
      toggleRow('Stream response', samplers.streaming !== false, (next) => set({ streaming: next })),
      h('div', { class: 'ecco-inline' },
        button('Copy from preset', () => {
          // The preset is not reachable from here; clearing is the honest
          // inverse, so offer reset plus an explicit hint instead of a fake.
          setSamplers(connection.id, { ...DEFAULT_SAMPLERS, enabled: false })
        }, { variant: 'small', title: 'Stop overriding and let the preset decide' }),
        h('span', { class: 'ecco-hint', text: 'Empty fields keep the preset value.' }),
      ),
    ]
    const active = samplers.enabled
    const samplersId = `samplers:${connection.id}`
    return section('Samplers', body, {
      hint: active ? 'overriding preset' : 'preset decides',
      id: samplersId,
      open: sectionState(samplersId, config.ui.showSamplers),
      onToggle: (open) => setSectionState(samplersId, open),
    })
  }

  // ── Render: reasoning ───────────────────────────────────────────────────
  function renderReasoning(connection: ConnectionProfile): HTMLElement {
    const settings = reasoningSettings(connection)
    const effort = String(settings.reasoningEffort ?? 'auto')
    const options = REASONING_EFFORTS.map((value) => ({ value, label: value === 'auto' ? 'Auto' : value }))
    if (!options.some((option) => option.value === effort)) options.push({ value: effort as any, label: effort })
    return section('Reasoning', [
      toggleRow('API reasoning', settings.apiReasoning === true,
        (next) => setReasoning(connection, { apiReasoning: next }),
        'Sends provider-native thinking parameters. Off strips every reasoning field.'),
      h('div', { class: 'ecco-grid' },
        selectField('Effort', effort as any, options, (next) => setReasoning(connection, { reasoningEffort: next })),
      ),
      h('p', { class: 'ecco-hint', text: 'Bound to this connection — the Reasoning tab edits the preset, this edits the connection.' }),
    ], {
      hint: `${settings.apiReasoning ? 'on' : 'off'} · ${effort}`,
      id: `reasoning:${connection.id}`,
      open: sectionState(`reasoning:${connection.id}`, false),
      onToggle: (open) => setSectionState(`reasoning:${connection.id}`, open),
    })
  }

  // ── Render: prompt library (shared, authored once) ──────────────────────
  //
  // The library is the single place prompt text is written. Connections only
  // pick ids out of it (see `renderPrompts`), because per-model copies drift.
  function setLibrary(items: PromptDelta[]): void {
    patchConfig({ prompts: items })
  }

  function updateLibraryItem(index: number, patch: Partial<PromptDelta>): void {
    setLibrary(config.prompts.map((item, position) => (position === index ? { ...item, ...patch } : item)))
  }

  function removeLibraryItem(index: number): void {
    setLibrary(config.prompts.filter((_, position) => position !== index))
  }

  function addLibraryItem(): void {
    if (config.prompts.length >= MAX_PROMPT_ITEMS) return
    // New items default to the tail: it is the cache-friendly position, and a
    // draft must never silently invalidate the cached prefix while being typed.
    const id = ctx.uuid?.v4 ? ctx.uuid.v4() : `prompt-${Date.now().toString(36)}`
    setLibrary([...config.prompts, {
      id,
      label: '',
      text: '',
      position: 'tail',
      role: 'system',
      depth: 0,
      enabled: true,
    }])
  }

  /** How many connections use a library prompt — shown so deletion is informed. */
  function usageCount(promptId: string): number {
    let count = 0
    for (const state of Object.values(config.connections)) {
      if (state.prompts?.active?.includes(promptId)) count += 1
    }
    return count
  }

  function renderLibraryItem(item: PromptDelta, index: number): HTMLElement {
    const patch = (next: Partial<PromptDelta>) => updateLibraryItem(index, next)
    const used = usageCount(item.id)
    return h('div', { class: 'ecco-prompt' },
      h('div', { class: 'ecco-prompt-head' },
        h('input', {
          class: 'ecco-input',
          type: 'text',
          value: item.label,
          placeholder: 'Label',
          'aria-label': 'Prompt label',
          onChange: (event: Event) => patch({ label: (event.target as HTMLInputElement).value }),
        }),
        button(item.enabled ? 'On' : 'Off', () => patch({ enabled: !item.enabled }), {
          variant: 'small',
          active: item.enabled,
          width: 40,
          title: item.enabled ? 'Shown in every model picker' : 'Hidden from model pickers',
        }),
        button('✕', () => removeLibraryItem(index), {
          variant: 'small',
          width: 28,
          ariaLabel: 'Remove this prompt',
          title: used ? `Used by ${used} connection${used === 1 ? '' : 's'}` : 'Remove this prompt',
        }),
      ),
      textArea(item.text, (next) => patch({ text: next }), {
        rows: 3,
        placeholder: 'Prompt text — {{model}}, {{provider}}, {{connection}}, {{generationType}}',
        ariaLabel: item.label || `Prompt ${index + 1}`,
      }),
      h('div', { class: 'ecco-prompt-meta' },
        selectField('Where', item.position, (['head', 'tail', 'depth'] as PromptPosition[]).map((value) => ({
          value,
          label: POSITION_LABELS[value],
        })), (next) => patch({ position: next })),
        selectField('Role', item.role, (['system', 'user', 'assistant'] as PromptRole[]).map((value) => ({
          value,
          label: value,
        })), (next) => patch({ role: next })),
        item.position === 'depth'
          ? numberField('Depth', item.depth, (next) => patch({ depth: next ?? 0 }), { min: 0, max: 200, step: 1, width: '64px' })
          : null,
        used ? badge(`${used} conn`, 'accent') : null,
      ),
    )
  }

  /** The library manager, rendered into its own host under the header. */
  function renderLibrary(): HTMLElement {
    const items = config.prompts
    const body: Child[] = [
    ]
    if (!items.length) {
      body.push(h('p', { class: 'ecco-hint', text: 'No prompts yet.' }))
    } else {
      for (let index = 0; index < items.length; index += 1) {
        body.push(renderLibraryItem(items[index], index))
      }
    }
    body.push(h('div', { class: 'ecco-inline' },
      button('Add prompt', addLibraryItem, {
        variant: 'small',
        disabled: items.length >= MAX_PROMPT_ITEMS,
        title: items.length >= MAX_PROMPT_ITEMS ? `Limit is ${MAX_PROMPT_ITEMS} prompts` : 'Add a prompt to the library',
      }),
      h('span', { class: 'ecco-hint', text: `${items.filter((item) => item.enabled).length} available` }),
    ))
    return section('Prompt library', body, {
      hint: `${items.length} prompt${items.length === 1 ? '' : 's'}`,
      id: 'prompt-library',
      open: sectionState('prompt-library', config.ui.showPrompts),
      onToggle: (open) => setSectionState('prompt-library', open),
    })
  }

  // ── Render: per-connection prompt selection ─────────────────────────────
  function setSelection(connectionId: string, selection: ConnectionPromptSelection): void {
    patchConfig({
      connections: {
        ...config.connections,
        [connectionId]: {
          ...(config.connections[connectionId] ?? { ignoredPromos: {} }),
          prompts: selection,
        },
      },
    })
  }

  function toggleSelection(connectionId: string, selection: ConnectionPromptSelection, promptId: string): void {
    const active = selection.active.includes(promptId)
      ? selection.active.filter((id) => id !== promptId)
      : [...selection.active, promptId]
    // Picking a prompt is an intent to use it, so enabling the set is part of
    // the same action — otherwise the checkbox looks broken until a second click.
    setSelection(connectionId, { enabled: active.length ? true : selection.enabled, active })
  }

  /**
   * Per-connection view: a picker only.
   *
   * No text editing here on purpose — that would recreate the per-model copies
   * this split exists to avoid.
   */
  function renderPrompts(connection: ConnectionProfile): HTMLElement {
    const selection = config.connections[connection.id]?.prompts ?? DEFAULT_SELECTION
    const library = config.prompts
    const used = library.filter((item) => selection.active.includes(item.id))
    const sending = used.filter((item) => item.enabled && item.text.trim().length > 0)
    const sectionId = `prompts:${connection.id}`

    const body: Child[] = [
      toggleRow('Apply prompts to this connection', selection.enabled,
        (next) => setSelection(connection.id, { ...selection, enabled: next })),
    ]

    if (!library.length) {
      body.push(h('p', { class: 'ecco-hint', text: 'The prompt library is empty. Add a prompt in the library above.' }))
    } else {
      const rows = library.map((item) => {
        const checked = selection.active.includes(item.id)
        const input = h('input', { type: 'checkbox', checked }) as HTMLInputElement
        input.addEventListener('change', () => toggleSelection(connection.id, selection, item.id))
        const unusable = !item.enabled || !item.text.trim().length
        return h('label', { class: `ecco-toggle ${unusable ? 'ecco-prompt-unusable' : ''}` },
          input,
          h('span', { class: 'ecco-toggle-body' },
            h('span', { class: 'ecco-toggle-label' }, ...(item.label ? [item.label] : [h('em', { text: 'untitled' })]),
              item.position !== 'tail' ? badge(item.position, 'muted') : null,
              item.role !== 'system' ? badge(item.role, 'muted') : null,
              !item.enabled ? badge('off', 'warn') : null,
              item.enabled && !item.text.trim().length ? badge('empty', 'warn') : null,
            ),
          ),
        )
      })
      body.push(h('div', { class: 'ecco-chips' }, ...rows))
    }

    let hint = 'off'
    if (selection.enabled) {
      if (sending.length) hint = `${sending.length} sent`
      else if (used.length) hint = 'selected, no text'
      else hint = 'none ticked'
    }
    return section('Prompts', body, {
      hint,
      id: sectionId,
      open: sectionState(sectionId, config.ui.showPrompts),
      onToggle: (open) => setSectionState(sectionId, open),
    })
  }
  // ── Render: tuning (usage + IDR) ────────────────────────────────────────
  function renderTuning(): HTMLElement {
    const usage = config.usage ?? DEFAULT_USAGE
    const setUsage = (patch: Record<string, number>) => patchConfig({ usage: { ...usage, ...patch } })
    const setMult = (bucket: string, value: number | null) => patchConfig({
      rankConfig: {
        ...config.rankConfig,
        precisionMultipliers: { ...config.rankConfig.precisionMultipliers, [bucket]: value ?? 1 },
      },
    })
    const guard: Child[] = [
      h('div', { class: 'ecco-field' },
        h('span', { class: 'ecco-field-label', text: 'Parser guard' }),
        toggleRow('Enforce parser on every connection', config.reasoningGuard !== false,
          (next) => {
            patchConfig({ reasoningGuard: next })
            if (next) void runReasoningGuard()
          },
          'Gives a connection without a reasoning binding one copied from your unbound preference, with autoParse forced on. Repairs delimiters that resolve to nothing. Leaves valid custom tags alone.'),
        h('div', { class: 'ecco-inline' },
          button('Apply now', () => { void runReasoningGuard(true) }, { variant: 'small' }),
          h('span', { class: 'ecco-saved', text: guardResult ?? 'runs automatically on load' }),
        ),
      ),
      h('div', { class: 'ecco-field' },
        h('span', { class: 'ecco-field-label', text: 'Picker cleanup' }),
        toggleRow('Hide LumiBooks in lorebook pickers', config.hideLumibooksInPickers !== false,
          (next) => patchConfig({ hideLumibooksInPickers: next }),
          'Hides auto-generated LumiBooks books from the multi-select "Add" lorebook pickers. The books stay visible and editable in the world book panel and the single book selector.'),
        toggleRow('Collapse "Recently Used" in the connection picker', config.collapseRecentConnections !== false,
          (next) => patchConfig({ collapseRecentConnections: next }),
          'Starts the connection picker with Recently Used folded. Click its header to expand it again; the collapsed state lasts until the picker closes.'),
      ),
    ]
    const tuning = section('Session shape & ranking', [
      ...guard,
      h('p', { class: 'ecco-hint', text: 'Costs below are one session at this shape. Change it to match how you actually chat.' }),
      h('div', { class: 'ecco-grid' },
        numberField('IDR per USD', config.idrRate, (v) => v && patchConfig({ idrRate: v }), { min: 1, max: 1_000_000, step: 100, suffix: 'Rp' }),
        numberField('Input min', usage.inputMin, (v) => setUsage({ inputMin: v ?? 0 }), { min: 0, max: 10_000_000, step: 500, suffix: 'tok' }),
        numberField('Input typical', usage.inputTyp, (v) => setUsage({ inputTyp: v ?? 0 }), { min: 0, max: 10_000_000, step: 500, suffix: 'tok' }),
        numberField('Input max', usage.inputMax, (v) => setUsage({ inputMax: v ?? 0 }), { min: 0, max: 10_000_000, step: 500, suffix: 'tok' }),
        numberField('Output typical', usage.outputTyp, (v) => setUsage({ outputTyp: v ?? 0 }), { min: 0, max: 1_000_000, step: 50, suffix: 'tok' }),
        numberField('Output max', usage.outputMax, (v) => setUsage({ outputMax: v ?? 0 }), { min: 0, max: 1_000_000, step: 50, suffix: 'tok' }),
        numberField('Cache hit rate', Math.round((usage.cacheHitRate ?? 0) * 100), (v) => setUsage({ cacheHitRate: Math.min(1, Math.max(0, (v ?? 0) / 100)) }), { min: 0, max: 100, step: 1, suffix: '%' }),
        numberField('Speed weight', config.rankConfig.tpsCompetenceWeight, (v) => patchConfig({
          rankConfig: { ...config.rankConfig, tpsCompetenceWeight: Math.min(1, Math.max(0, v ?? 0)) },
        }), { min: 0, max: 1, step: 0.05 }),
      ),
      h('div', { class: 'ecco-grid' },
        ...Object.keys(config.rankConfig.precisionMultipliers).map((bucket) =>
          numberField(bucket, config.rankConfig.precisionMultipliers[bucket], (v) => setMult(bucket, v), { min: 0, max: 2, step: 0.01 }),
        ),
      ),
      h('div', { class: 'ecco-field' },
        h('span', { class: 'ecco-field-label', text: 'Sampler-excluded providers' }),
        h('div', { class: 'ecco-chips' },
          ...(config.samplerExcludedProviders ?? []).map((provider) =>
            chip(provider, {
              tone: 'warn',
              title: 'These connections keep their preset samplers',
              onRemove: () => patchConfig({
                samplerExcludedProviders: (config.samplerExcludedProviders ?? []).filter((entry) => entry !== provider),
              }),
            }),
          ),
          (() => {
            const input = h('input', {
              class: 'ecco-input',
              type: 'text',
              placeholder: '+ provider id',
              style: 'width:110px;padding:2px 6px;font-size:10.5px',
            }) as HTMLInputElement
            const commit = () => {
              const value = input.value.trim().toLowerCase()
              if (!value) return
              if ((config.samplerExcludedProviders ?? []).includes(value)) { input.value = ''; return }
              patchConfig({ samplerExcludedProviders: [...(config.samplerExcludedProviders ?? []), value] })
              input.value = ''
            }
            input.addEventListener('change', commit)
            input.addEventListener('keydown', (event: KeyboardEvent) => {
              if (event.key === 'Enter') { event.preventDefault(); commit() }
            })
            return input
          })(),
        ),
        h('p', { class: 'ecco-hint', text: 'Sampler overrides are skipped for these providers so their fixed constraints cannot be violated.' }),
      ),
      h('div', { class: 'ecco-inline' },
        button('Reset session shape', () => patchConfig({
          usage: { ...DEFAULT_USAGE },
          idrRate: DEFAULT_IDR_RATE,
          rankConfig: { ...DEFAULT_RANK_CONFIG, precisionMultipliers: { ...DEFAULT_RANK_CONFIG.precisionMultipliers } },
        }), { variant: 'small' }),
        h('span', { class: 'ecco-saved', text: 'saved automatically' }),
      ),
    ], {
      hint: `Rp ${config.idrRate.toLocaleString('id-ID')}/USD`,
      id: 'tuning',
      open: sectionState('tuning', config.ui.showTuning),
      onToggle: (open) => setSectionState('tuning', open),
    })
    return tuning
  }

  // ── Render: one connection card ─────────────────────────────────────────
  function renderCard(connection: ConnectionProfile): HTMLElement {
    const isActive = connection.id === activeProfileId
    const isOpen = expanded.has(connection.id)
    const entry = discovery.get(connection.id)
    const ranked = rankedCache.get(connection.id) ?? []
    const allowed = allowedFor(connection)
    const average = allowedAverageCost(ranked)
    const rank = modelRankCache[connection.id] ?? -1
    const alerts = alertsFor(connection)
    const isNano = connection.provider === 'nanogpt'

    const nameInput = h('input', {
      class: 'ecco-input',
      type: 'text',
      value: connection.name,
      title: 'Connection name — edits save on blur or Enter',
      style: 'flex:1;min-width:80px;padding:2px 6px;font-size:11.5px',
    }) as HTMLInputElement
    const commitName = () => {
      const next = nameInput.value.trim()
      if (!next || next === connection.name) { nameInput.value = connection.name; return }
      void api<ConnectionProfile>(`/connections/${connection.id}`, {
        method: 'PUT',
        body: JSON.stringify({ name: next }),
      }).then((updated) => {
        const index = connections.findIndex((item) => item.id === connection.id)
        if (index >= 0) connections[index] = { ...connections[index], ...updated }
        render()
      }).catch((err: any) => {
        nameInput.value = connection.name
        ctx.toast?.error?.(`Rename failed: ${err?.message ?? err}`)
      })
    }
    nameInput.addEventListener('blur', commitName)
    nameInput.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Enter') { event.preventDefault(); nameInput.blur() }
      if (event.key === 'Escape') { nameInput.value = connection.name; nameInput.blur() }
    })

    const meta: Child[] = [
      h('span', { text: connection.provider }),
      connection.model ? h('span', { text: `· ${connection.model}` }) : null,
      isNano && config.ui.showRank && rank > 0 ? h('span', { class: 'ecco-rank', text: `· #${rank} price` }) : null,
      average !== null
        ? h('span', { class: 'ecco-cost', text: `· ${formatIdr(average, config.idrRate)}`, title: `Typical session · ${formatUsd(average)}` })
        : null,
      alerts.length ? badge(`${alerts.length} alert${alerts.length > 1 ? 's' : ''}`, 'warn') : null,
      entry?.status === 'loading' ? h('span', { class: 'ecco-sub', text: '· loading…' }) : null,
      entry?.status === 'error' ? h('span', { class: 'ecco-error', text: '· provider error' }) : null,
    ]

    const head = h('div', {
      class: 'ecco-row',
      onClick: (event: Event) => {
        const target = event.target as HTMLElement
        if (target.closest('input,button,select')) return
        if (expanded.has(connection.id)) expanded.delete(connection.id)
        else expanded.add(connection.id)
        render()
      },
    },
      h('span', { class: 'ecco-dot' }),
      h('span', { class: 'ecco-row-main' },
        isOpen ? nameInput : h('span', { class: 'ecco-name', text: connection.name }),
        h('span', { class: 'ecco-meta' }, ...meta),
      ),
      button(isActive ? 'Active' : 'Set active', () => setActive(connection), {
        variant: 'small',
        disabled: isActive,
        title: isActive ? 'Already the active connection' : 'Make this the active connection',
      }),
      h('span', { class: 'ecco-chevron', text: isOpen ? '▾' : '▸' }),
    )

    const card = h('div', { class: `ecco-card ${isActive ? 'ecco-active' : ''}` }, head)
    if (!isOpen) return card

    const detail: Child[] = []
    if (isNano) {
      const alertsBlock = renderAlerts(connection)
      if (alertsBlock) detail.push(alertsBlock)
      const tableId = `table:${connection.id}`
      detail.push(section('Provider table', [
        renderProviderTable(connection),
      ], {
        hint: `${(rankedCache.get(connection.id) ?? []).filter((row) => row.available !== false).length} available`,
        id: tableId,
        open: sectionState(tableId, config.ui.showProviderTable),
        onToggle: (open) => setSectionState(tableId, open),
      }))
      detail.push(renderRouting(connection))
      requestSpeeds(connection)
    } else {
      detail.push(h('p', { class: 'ecco-hint', text: 'Provider ranking is available for NanoGPT connections only.' }))
    }
    detail.push(renderReasoning(connection))
    detail.push(renderPrompts(connection))
    detail.push(renderSamplers(connection))
    detail.push(h('div', { class: 'ecco-inline' },
      isNano ? button('Refresh this model', () => { void refreshConnection(connection) }, { variant: 'small' }) : null,
      button('Edit in Connections', () => openConnectionsTab(), { variant: 'small', title: 'Open the native Connections drawer for keys and provider-specific fields' }),
    ))

    card.append(h('div', { class: 'ecco-detail' }, ...detail))
    return card
  }

  function setActive(connection: ConnectionProfile): void {
    try {
      // `setActiveAcknowledged` persists through the host; the plain setter is
      // store-only and would not survive a reload.
      if (ctx.connections?.setActiveAcknowledged) {
        ctx.connections.setActiveAcknowledged(connection.id, 'user_selection')
          .then(() => { activeProfileId = connection.id; render() })
          .catch((err: any) => ctx.toast?.error?.(`Could not switch: ${err?.message ?? err}`))
        return
      }
      ctx.connections?.setActive?.(connection.id)
      activeProfileId = connection.id
      render()
    } catch (err: any) {
      ctx.toast?.error?.(`Could not switch: ${err?.message ?? err}`)
    }
  }

  function openConnectionsTab(): void {
    try {
      // The native Connections drawer is a host tab; activating it is a
      // sidebar switch the extension cannot perform directly.
      ctx.toast?.info?.('Connection keys and provider fields live in the Connections drawer.', { title: 'Ecco' })
    } catch { /* ignore */ }
  }

  // ── Render: shell and list ──────────────────────────────────────────────
  let listHost: HTMLElement | null = null

  function filteredConnections(): ConnectionProfile[] {
    const query = search.trim().toLowerCase()
    let list = connections
    if (query) {
      list = list.filter((connection) => {
        const entry = discovery.get(connection.id)
        const providers: string[] = (entry?.data?.providers ?? []).map((row: any) => `${row.provider} ${row.displayName ?? ''}`)
        return [
          connection.name,
          connection.provider,
          connection.model,
          ...providers,
        ].join(' ').toLowerCase().includes(query)
      })
    }
    const ui = config.ui
    if (ui.sortBy === 'rank') {
      return [...list].sort((a, b) => {
        const ra = modelRankCache[a.id] ?? Number.POSITIVE_INFINITY
        const rb = modelRankCache[b.id] ?? Number.POSITIVE_INFINITY
        if (ra !== rb) return ra - rb
        return a.name.localeCompare(b.name)
      })
    }
    if (ui.sortBy === 'in' || ui.sortBy === 'out' || ui.sortBy === 'session') {
      return [...list].sort((a, b) => {
        const ca = allowedAverageCost(rankedCache.get(a.id) ?? []) ?? Number.POSITIVE_INFINITY
        const cb = allowedAverageCost(rankedCache.get(b.id) ?? []) ?? Number.POSITIVE_INFINITY
        return ca - cb
      })
    }
    if (ui.sortBy === 'speed') {
      return [...list].sort((a, b) => {
        const ta = Math.max(0, ...((rankedCache.get(a.id) ?? []).map((row) => row.tps ?? 0)))
        const tb = Math.max(0, ...((rankedCache.get(b.id) ?? []).map((row) => row.tps ?? 0)))
        return tb - ta
      })
    }
    return [...list].sort((a, b) => a.name.localeCompare(b.name))
  }

  function renderList(): void {
    if (!listHost) return
    clear(listHost)
    if (loadingConnections) {
      listHost.append(h('div', { class: 'ecco-empty', text: 'Loading connections…' }))
      return
    }
    if (lastError) {
      listHost.append(h('div', { class: 'ecco-error', text: lastError }))
      listHost.append(button('Retry', () => void loadConnections(), { variant: 'small' }))
      return
    }
    if (!connections.length) {
      listHost.append(h('div', { class: 'ecco-empty', text: 'No connections yet. Create one in the Connections drawer.' }))
      return
    }
    const list = filteredConnections()
    if (!list.length) {
      listHost.append(h('div', { class: 'ecco-empty', text: 'No connection matches that filter.' }))
      return
    }
    const wrapper = h('div', { class: 'ecco-list' })
    for (const connection of list) wrapper.append(renderCard(connection))
    listHost.append(wrapper)
  }

  // ── Render: shell ───────────────────────────────────────────────────────
  /** Region that holds the Tuning block, replaced on its own. */
  let tuningHost: HTMLElement | null = null
  /** Region that holds the shared prompt library, replaced on its own. */
  let libraryHost: HTMLElement | null = null
  /** The search input is created once and reused for the life of the tab. */
  let searchInput: HTMLInputElement | null = null

  /**
   * Build the static shell once.
   *
   * `render()` used to rebuild everything on every change, which replaced the
   * search input while you were typing into it — the box lost focus and the
   * typed text was discarded, several times a second while provider lists
   * streamed in. The shell now survives; only the list and the tuning region
   * are redrawn.
   */
  function renderShell(): void {
    clear(root)
    append(root, [
      h('div', { class: 'ecco-inline' },
        h('div', { class: 'ecco-row-main' },
          h('span', { class: 'ecco-title', text: 'Ecco' }),
          h('span', { class: 'ecco-sub', text: 'connection ranks · allowed providers · samplers · reasoning · prompts' }),
        ),
        button('Tuning', () => patchConfig({ ui: { ...config.ui, showTuning: !config.ui.showTuning } }), {
          variant: 'small',
          title: 'Session shape, IDR rate, ranking weights',
        }),
      ),
      renderToolbar(),
      (() => { libraryHost = h('div', { class: 'ecco-library-host' }); return libraryHost })(),
      (() => { tuningHost = h('div', { class: 'ecco-tuning-host' }); return tuningHost })(),
      (() => { listHost = h('div', { class: 'ecco-list-host' }); return listHost })(),
    ])
  }

  /**
   * Redraw without disturbing the shell.
   *
   * Focus and caret position in the search box survive because the input node
   * is never replaced; only the list and the tuning region are rebuilt.
   */
  function render(): void {
    if (!panelBuilt) return
    if (!root.firstChild) renderShell()
    if (searchInput && searchInput.value !== search) searchInput.value = search
    if (rankButton) {
      const label = config.ui.showRank ? 'Rank on' : 'Rank off'
      if (rankButton.textContent !== label) rankButton.textContent = label
      rankButton.classList.toggle('ecco-on', config.ui.showRank)
    }
    if (libraryHost) {
      clear(libraryHost)
      libraryHost.append(renderLibrary())
    }
    if (tuningHost) {
      clear(tuningHost)
      tuningHost.append(renderTuning())
    }
    renderList()
  }

  // ── Boot ────────────────────────────────────────────────────────────────
  ctx.sendToBackend({ type: 'ecco:get' })
  // Load connections once at boot so the reasoning guard still runs before
  // the first generation, but keep the panel DOM, provider discovery and
  // per-card speed lookups (12 NanoGPT connections here) off the page-load
  // path. Everything is built on the first activation instead.
  void loadConnections()
  function ensurePanelBuilt(): void {
    if (panelBuilt) return
    panelBuilt = true
    tab.root.append(root)
    renderShell()
    render()
    if (!connectionsLoaded) {
      // A boot-time load may still be in flight; its completion calls render()
      // and fillDiscoveries(), both of which now see the built panel.
      if (!loadingConnections) void loadConnections()
    } else {
      void fillDiscoveries()
      maybeRunGuard()
    }
  }
  // Build immediately at boot. The lazy "Canvas hotfix" watcher was removed:
  // it keyed panel construction off Canvas's synthetic boot clicks and left
  // panels unbuilt until the watcher settled.
  ensurePanelBuilt()

  /**
   * Follow the host's active-profile value.
   *
   * Without this the panel only learned the active connection when the list was
   * (re)fetched, so switching model in the composer left the old card crowned
   * until a reload. `subscribe` is the free projection of the same store value
   * `getActive` reads.
   */
  let unsubscribeActive: (() => void) | null = null
  try {
    const subscribe = (ctx.connections as any)?.subscribe
    if (typeof subscribe === 'function') {
      unsubscribeActive = subscribe.call(ctx.connections, () => {
        const before = activeProfileId
        syncActiveFromHost()
        if (activeProfileId !== before) render()
      }) ?? null
    }
  } catch { /* older host: no subscription surface */ }

  let refreshTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
    // Prices and availability drift; refresh hourly while the tab is visible.
    if (document.visibilityState !== 'visible') return
    for (const entry of discovery.values()) entry.status = 'idle'
    void fillDiscoveries()
  }, 60 * 60 * 1000)

  return {
    activate: () => {
      try { tab.activate?.() } catch { /* placement disposed */ }
      ensurePanelBuilt()
      // The store can move while the tab is closed (composer picker, other
      // extension, another window); re-read it rather than trusting the last
      // value this panel happened to see.
      syncActiveFromHost()
      render()
    },
    dispose: () => {
      if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null }
      stopPresetFollow()
      try { unsubscribeActive?.() } catch { /* dispose is best-effort */ }
      unsubscribeActive = null
      unsubscribeBackend?.()
      pickerCleanup.dispose()
      for (const dispose of tagInterceptorDisposers.splice(0)) {
        try { dispose() } catch { /* dispose is best-effort */ }
      }
      tab.destroy?.()
    },
  }
}
