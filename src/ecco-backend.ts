/**
 * Local Mods — Ecco backend.
 *
 * Two jobs:
 *  1. Own the Ecco config file (`ecco.json` in extension storage), including
 *     per-connection samplers. The frontend never writes this file directly;
 *     it sends patches, so a corrupt write cannot wedge generation.
 *  2. Apply those samplers at generation time through a `generation_parameters`
 *     interceptor. Interceptor parameters merge AFTER assembled preset
 *     parameters (preset < interceptor < request), which is exactly the
 *     override point we need: a preset keeps owning prompt structure while a
 *     connection owns its own sampler values.
 *  3. Apply the per-connection prompt delta in the same interceptor. This is
 *     the only hook that both sees the fully assembled message array and knows
 *     which model is about to receive it, which is what makes a
 *     model-specific prompt possible at all — see `ecco-prompts.ts` for what
 *     that can and cannot mean.
 *
 * This module registers no commands of its own — `spindle.commands.register`
 * REPLACES the whole set, so the host entry point merges command lists and
 * calls `invoke` from its single onInvoked handler.
 */

import {
  defaultConfig,
  isSamplerExcluded,
  normalizeConfig,
  promptsFor,
  pruneIgnored,
  samplerParameters,
  samplersFor,
  type EccoConfig,
} from './ecco-config'
import { applyPromptDeltas } from './ecco-prompts'

const CONFIG_PATH = 'ecco.json'

function log(spindle: any, message: string): void {
  try {
    spindle.log?.info?.(`[ecco] ${message}`)
  } catch {
    try { console.log(`[ecco] ${message}`) } catch { /* ignore */ }
  }
}

export interface EccoBackendHandle {
  /** Command-palette entries this feature contributes. */
  commands: Array<{ id: string; label: string; description?: string }>
  /** Run one of this feature's commands. Returns false when unknown. */
  invoke: (commandId: string, spindle: any) => Promise<boolean>
  dispose: () => void
}

export function installEccoBackend(spindle: any): EccoBackendHandle {
  // State is per-installation, not module-global: a reload or a second install
  // in the same process must not inherit another instance's config or timer.
  let config: EccoConfig = defaultConfig()
  let loaded = false
  let saveTimer: ReturnType<typeof setTimeout> | null = null

  async function loadConfig(): Promise<EccoConfig> {
    // Proofsheet is the control plane now and writes this same storage file.
    // Reload it on every read so a manager edit reaches the interceptor
    // without an extension restart. Keep the last good config if a read fails.
    try {
      const raw = await spindle.storage.getJson(CONFIG_PATH, { fallback: null })
      config = pruneIgnored(normalizeConfig(raw))
    } catch (err: any) {
      if (!loaded) {
        log(spindle, `config load failed: ${err?.message ?? err}`)
        config = defaultConfig()
      }
    }
    loaded = true
    return config
  }

  /** Debounced write: a slider drag must not cause one file write per pixel. */
  function scheduleSave(): void {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void persist()
    }, 400)
  }

  async function persist(): Promise<void> {
    try {
      await spindle.storage.setJson(CONFIG_PATH, config, { indent: 2 })
    } catch (err: any) {
      log(spindle, `config save failed: ${err?.message ?? err}`)
      try { spindle.toast?.error?.(`Ecco settings could not be saved: ${err?.message ?? err}`) } catch { /* ignore */ }
    }
  }

  /** Push config to every connected frontend document so panels stay in sync. */
  function broadcast(): void {
    try {
      spindle.sendToFrontend({ type: 'ecco:config', config })
    } catch { /* no frontend connected */ }
  }

  /**
   * Apply a partial config patch.
   *
   * `connections` merges one level deeper than everything else: replacing the
   * whole map would drop per-connection sampler edits from another tab.
   */
  function applyPatch(patch: any): EccoConfig {
    const safe = patch && typeof patch === 'object' ? patch : {}
    const next = normalizeConfig({
      ...config,
      ...safe,
      usage: { ...config.usage, ...(safe.usage ?? {}) },
      rankConfig: {
        ...config.rankConfig,
        ...(safe.rankConfig ?? {}),
        precisionMultipliers: {
          ...config.rankConfig.precisionMultipliers,
          ...(safe.rankConfig?.precisionMultipliers ?? {}),
        },
      },
      ui: { ...config.ui, ...(safe.ui ?? {}) },
      connections: Object.hasOwn(safe, 'connections')
        ? { ...config.connections, ...(safe.connections ?? {}) }
        : config.connections,
    })
    config = pruneIgnored(next)
    scheduleSave()
    return config
  }

  /** Genuinely new sampler payload, or null when the connection has none. */
  async function overridesFor(
    connectionId: string | null | undefined,
    provider: string | null | undefined,
  ): Promise<Record<string, unknown> | null> {
    await loadConfig()
    // Providers with fixed sampler constraints must keep their own behaviour:
    // an override here would be rejected upstream, not silently ignored.
    if (isSamplerExcluded(config, provider)) return null
    const samplers = samplersFor(config, connectionId)
    if (!samplers.enabled) return null
    const params = samplerParameters(samplers)
    return Object.keys(params).length ? params : null
  }

  /**
   * Apply the connection's selected library prompts to the assembled messages.
   *
   * Returns null when nothing resolves, so a connection that never used the
   * feature produces exactly the same message array it always did — same
   * identity, not merely the same content.
   */
  async function promptDeltaFor(
    messages: any[],
    connectionId: string | null | undefined,
    descriptor: any,
    generationType: string | null | undefined,
  ): Promise<{ messages: any[]; breakdown: any[] } | null> {
    await loadConfig()
    const items = promptsFor(config, connectionId)
    if (!items.length) return null
    const result = applyPromptDeltas(messages, items, {
      model: descriptor?.model ?? null,
      provider: descriptor?.provider ?? null,
      connection: descriptor?.connectionName ?? null,
      generationType: generationType ?? null,
    })
    return result.breakdown.length ? result : null
  }

  let interceptorDisposer: (() => void) | null = null
  try {
    interceptorDisposer = spindle.registerInterceptor(async (messages: any[], context: any) => {
      const descriptor = context?.mainDispatch?.descriptor
      // The host's prompt-assembly context carries the connection id at the
      // top level; mainDispatch is only populated on the bound-dispatch path.
      // Without this fallback the inert context made every Ecco sampler and
      // prompt delta silently do nothing on ordinary chat generations.
      const connectionId = descriptor?.connectionId ?? context?.connectionId ?? null

      const delta = await promptDeltaFor(
        messages,
        connectionId,
        descriptor,
        context?.generationType,
      )
      const samplers = await overridesFor(
        connectionId,
        descriptor?.provider ?? context?.provider ?? null,
      )

      // A bare array means "no parameter override and no message change" — the
      // preset stays in charge and the message array is passed through by
      // identity, which is what every pre-existing connection expects.
      if (!delta && !samplers) return messages

      const result: Record<string, unknown> = {
        messages: delta ? delta.messages : messages,
      }
      if (delta) result.breakdown = delta.breakdown
      if (samplers) result.parameters = samplers
      return result
    }, 120)
    log(spindle, 'sampler + prompt-delta interceptor registered')
  } catch (err: any) {
    log(spindle, `interceptor registration failed: ${err?.message ?? err}`)
  }

  // The frontend registers reasoning-tag interceptors as a display safety net.
  // Declaring the capability here is what lets the host wait for those
  // interceptors before revealing a chat; without it the net still strips,
  // but the host's readiness check never learns the extension participates.
  let tagCapabilityDisposer: (() => void) | null = null
  try {
    tagCapabilityDisposer = spindle.frontendCapabilities?.declare?.('message_tag_interceptor') ?? null
  } catch (err: any) {
    log(spindle, `tag interceptor capability failed: ${err?.message ?? err}`)
  }

  /**
   * Speed measurements (tokens/sec and time-to-first-token) per provider.
   *
   * The host's own `/api/v1/nanogpt/providers/preview` route maps only
   * provider/displayName/available/pricing/effectivePricing/quantization, so
   * `tps`, `ttftMs` and the model-level `autoTps` are dropped before the panel
   * ever sees them. The upstream endpoint is public and returns them, and the
   * frontend cannot fetch it directly (the extension CSP is `connect-src
   * 'self'`), so it is fetched here through the host's CORS proxy — the
   * sanctioned path, since the security scanner hard-blocks native `fetch`.
   *
   * Returns only speed data; pricing already arrives through the host route, so
   * there is no second source of truth for money.
   */
  const speedCache = new Map<string, { at: number; data: EccoSpeedResult }>()
  const SPEED_TTL_MS = 30 * 60 * 1000

  interface EccoSpeedProvider { provider: string; tps: number | null; ttftMs: number | null }
  interface EccoSpeedResult {
    ok: boolean
    autoTps: number | null
    autoTtftMs: number | null
    providers: EccoSpeedProvider[]
    /** Why the fetch failed, for the panel to show instead of a silent dash. */
    error?: string
    /** When the measurement was taken, so the UI can label it as recent. */
    fetchedAt: number
  }

  function finiteOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }

  async function fetchSpeed(model: string): Promise<EccoSpeedResult> {
    const cached = speedCache.get(model)
    if (cached && Date.now() - cached.at < SPEED_TTL_MS) return cached.data
    const failed = (error: string): EccoSpeedResult => ({
      ok: false, autoTps: null, autoTtftMs: null, providers: [], error, fetchedAt: Date.now(),
    })
    try {
      if (typeof spindle.cors !== 'function') return failed('cors proxy unavailable on this host')
      const url = `https://nano-gpt.com/api/models/${encodeURIComponent(model)}/providers`
      const response = await spindle.cors(url, { method: 'GET', headers: { Accept: 'application/json' } })
      if (!response || response.status !== 200 || typeof response.body !== 'string') {
        return failed(`HTTP ${response?.status ?? '?'}`)
      }
      const parsed = JSON.parse(response.body)
      const rows: any[] = Array.isArray(parsed?.providers) ? parsed.providers : []
      const data: EccoSpeedResult = {
        ok: rows.length > 0,
        autoTps: finiteOrNull(parsed?.autoTps),
        autoTtftMs: finiteOrNull(parsed?.autoTtftMs),
        providers: rows.map((row) => ({
          provider: String(row?.provider ?? ''),
          tps: finiteOrNull(row?.tps),
          ttftMs: finiteOrNull(row?.ttftMs),
        })).filter((row) => row.provider),
        fetchedAt: Date.now(),
      }
      // Only cache a real answer; a failure should be retried on the next ask.
      if (data.ok) speedCache.set(model, { at: Date.now(), data })
      return data
    } catch (err: any) {
      return failed(err?.message ?? String(err))
    }
  }

  async function handleFrontendMessage(payload: any, userId: string): Promise<void> {
    if (!payload || typeof payload !== 'object') return
    switch (payload.type) {
      case 'ecco:get': {
        const current = await loadConfig()
        spindle.sendToFrontend({ type: 'ecco:config', config: current }, userId)
        return
      }
      case 'ecco:patch': {
        await loadConfig()
        const current = applyPatch(payload.patch)
        broadcast()
        void persist()
        spindle.sendToFrontend({ type: 'ecco:config', config: current }, userId)
        return
      }
      case 'ecco:speed': {
        const model = typeof payload.model === 'string' ? payload.model.trim() : ''
        if (!model) return
        const data = await fetchSpeed(model)
        spindle.sendToFrontend({ type: 'ecco:speed', connectionId: payload.connectionId ?? null, model, data }, userId)
        return
      }
      case 'ecco:hidden-books': {
        // Proofsheet is a separate local service; the extension page cannot
        // reach its port under connect-src, so the backend reads the list
        // Proofsheet marks hidden and hands the names to the picker cleanup.
        let hidden: string[] = []
        let hiddenIds: string[] = []
        try {
          const base = typeof payload.url === 'string' && /^https?:\/\//i.test(payload.url)
            ? payload.url.replace(/\/+$/, '')
            : 'http://127.0.0.1:8791'
          if (typeof spindle.cors === 'function') {
            const response = await spindle.cors(`${base}/api/lorebooks`, {
              method: 'GET',
              headers: { Accept: 'application/json' },
            })
            if (response && response.status === 200 && typeof response.body === 'string') {
              const parsed = JSON.parse(response.body)
              const list = Array.isArray(parsed?.hiddenBooks) ? parsed.hiddenBooks : []
              hidden = list
                .map((book: any) => (typeof book?.name === 'string' ? book.name : ''))
                .filter((name: string) => name.length > 0)
              hiddenIds = list
                .map((book: any) => (typeof book?.id === 'string' ? book.id : ''))
                .filter((id: string) => id.length > 0)
            }
          }
        } catch {
          /* Proofsheet not running: fall back to the local LumiBooks detection */
        }
        spindle.sendToFrontend(
          { type: 'ecco:hidden-books', requestId: payload.requestId ?? null, hidden, hiddenIds },
          userId,
        )
        return
      }
      case 'ecco:reset': {
        config = defaultConfig()
        scheduleSave()
        broadcast()
        void persist()
        spindle.sendToFrontend({ type: 'ecco:config', config }, userId)
        return
      }
      default:
        return
    }
  }

  let frontendUnsub: (() => void) | null = null
  try {
    frontendUnsub = spindle.onFrontendMessage((payload: any, userId: string) => {
      void handleFrontendMessage(payload, userId)
    })
  } catch (err: any) {
    log(spindle, `frontend message binding failed: ${err?.message ?? err}`)
  }

  void loadConfig()

  return {
    commands: [
      { id: 'ecco.open', label: 'Ecco — connection console', description: 'Open the Ecco connection tab' },
    ],
    async invoke(commandId: string, api: any): Promise<boolean> {
      if (commandId !== 'ecco.open') return false
      try {
        // The frontend owns the drawer; ask the connected document to activate
        // the tab by its stable extension tab id (canonicalized before the
        // per-load counter suffix).
        api.sendToFrontend({ type: 'ecco:activate-tab' })
        await api.ui.openDrawerTab('spindle:ecco:tab:ecco').catch(() => undefined)
      } catch (err: any) {
        log(api, `open tab failed: ${err?.message ?? err}`)
      }
      return true
    },
    dispose() {
      try { interceptorDisposer?.() } catch { /* ignore */ }
      try { tagCapabilityDisposer?.() } catch { /* ignore */ }
      try { frontendUnsub?.() } catch { /* ignore */ }
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    },
  }
}
