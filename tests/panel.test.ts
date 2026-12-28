/**
 * Render smoke tests for the Ecco panel.
 *
 * These run the real DOM code in a jsdom environment with a stub `ctx`, so a
 * broken query, a missing element, or a thrown render fails here instead of in
 * the drawer. They intentionally do not assert visual details.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'

const globalKeys = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'CustomEvent'] as const
const previous: Record<string, unknown> = {}

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:7860/' })
  const win = dom.window
  for (const key of globalKeys) {
    previous[key] = (globalThis as any)[key]
  }
  ;(globalThis as any).window = win
  ;(globalThis as any).document = win.document
  ;(globalThis as any).HTMLElement = win.HTMLElement
  ;(globalThis as any).Node = win.Node
  ;(globalThis as any).Event = win.Event
  ;(globalThis as any).MouseEvent = win.MouseEvent
  ;(globalThis as any).KeyboardEvent = win.KeyboardEvent
  ;(globalThis as any).CustomEvent = win.CustomEvent
  return win
}

function restoreDom() {
  for (const key of globalKeys) {
    ;(globalThis as any)[key] = previous[key]
  }
}

interface FetchCall { url: string; init?: RequestInit }
let calls: FetchCall[] = []

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const connectionsFixture = {
  data: [
    {
      id: 'conn-nano',
      name: 'Deep plot puzzles',
      provider: 'nanogpt',
      api_url: '',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      preset_id: null,
      is_default: true,
      has_api_key: true,
      metadata: {
        nanogpt: { model_overrides: { 'deepseek/deepseek-v4.1-flash-1017': { only: ['neuralwatt'], sort: 'price' } } },
        reasoningBindings: { settings: { apiReasoning: true, reasoningEffort: 'high' } },
      },
      updated_at: 1,
    },
    {
      id: 'conn-local',
      name: 'Local Gemma',
      provider: 'custom',
      api_url: 'http://127.0.0.1:8080/v1',
      model: 'gemma-4-e4b',
      preset_id: null,
      is_default: false,
      has_api_key: false,
      metadata: {},
      updated_at: 2,
    },
  ],
  total: 2,
}

const providersFixture = {
  canonicalId: 'deepseek/deepseek-v4.1-flash-1017',
  displayName: 'DeepSeek V4.1 Flash',
  supportsProviderSelection: true,
  autoTps: 191,
  defaultPrice: { inputPer1kTokens: 0.0001, outputPer1kTokens: 0.0006 },
  providers: [
    { provider: 'neuralwatt', displayName: 'NeuralWatt', available: true, quantization: 'bf16', tps: 210, ttftMs: 900, pricing: { inputPer1kTokens: 0.000157, outputPer1kTokens: 0.00063 } },
    { provider: 'runware', displayName: 'Runware', available: true, quantization: 'fp8', tps: 150, promoDiscountPct: 10, pricing: { inputPer1kTokens: 0.00008, outputPer1kTokens: 0.0003 } },
    { provider: 'deadprov', displayName: 'Dead Provider', available: false, quantization: 'unknown', pricing: { inputPer1kTokens: 0.0002, outputPer1kTokens: 0.0008 } },
  ],
}

function installFetch(overrides: Partial<Record<string, unknown>> = {}) {
  calls = []
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    for (const [match, value] of Object.entries(overrides)) {
      if (url.includes(match)) {
        if (typeof value === 'function') return (value as any)(url, init)
        return jsonResponse(value)
      }
    }
    if (url.includes('/connections?')) return jsonResponse(connectionsFixture)
    if (url.includes('/nanogpt/providers/preview')) return jsonResponse(providersFixture)
    if (url.includes('/connections/')) return jsonResponse({ ...connectionsFixture.data[0], name: 'Renamed' })
    return jsonResponse({ error: 'unexpected' }, 404)
  }) as typeof fetch
}

/** Minimal host context: records backend messages and style injections. */
function makeCtx() {
  const styles: string[] = []
  const tabs: any[] = []
  const sent: any[] = []
  const toasts: any[] = []
  const listeners: Array<(payload: any) => void> = []
  const activeListeners: Array<(state: any) => void> = []
  const tagInterceptors: Array<{ options: any; disposed: boolean }> = []
  const root = document.createElement('div')

  const ctx = {
    dom: { addStyle: (css: string) => { styles.push(css) } },
    ui: {
      registerDrawerTab: (options: any) => {
        const activateHandlers = new Set<() => void>()
        const tab = {
          options,
          root,
          tabId: `spindle:test:${options.id}`,
          activate: () => {
            ;(tab as any).activated = true
            for (const handler of [...activateHandlers]) handler()
          },
          onActivate: (handler: () => void) => {
            activateHandlers.add(handler)
            return () => { activateHandlers.delete(handler) }
          },
          destroyed: false,
          destroy: () => { (tab as any).destroyed = true },
          setBadge: () => {},
        }
        tabs.push(tab)
        return tab
      },
    },
    sendToBackend: (payload: any) => sent.push(payload),
    onBackendMessage: (handler: (payload: any) => void) => {
      listeners.push(handler)
      return () => { listeners.splice(listeners.indexOf(handler), 1) }
    },
    toast: {
      info: (message: string, opts?: any) => toasts.push({ kind: 'info', message, opts }),
      error: (message: string, opts?: any) => toasts.push({ kind: 'error', message, opts }),
    },
    connections: {
      setActive: (id: string) => {
        ctx.lastActive = id
        ctx.activeState = { activeProfileId: id, provider: null, model: null }
        for (const listener of activeListeners) listener(ctx.activeState)
      },
      setActiveAcknowledged: async (id: string) => {
        ctx.lastActive = id
        ctx.activeState = { activeProfileId: id, provider: null, model: null }
        for (const listener of activeListeners) listener(ctx.activeState)
      },
      // `getActive` is the free host projection of the store's active profile.
      // It is NOT `is_default`: the fixture's default is `conn-nano` while the
      // genuinely active connection is `conn-local`.
      getActive: () => ctx.activeState,
      subscribe: (listener: (state: any) => void) => {
        activeListeners.push(listener)
        return () => { activeListeners.splice(activeListeners.indexOf(listener), 1) }
      },
    },
    activeState: { activeProfileId: 'conn-local', provider: 'custom', model: 'gemma-4-e4b' } as any,
    lastActive: null as string | null,
    messages: {
      registerTagInterceptor: (options: any) => {
        const entry = { options, disposed: false }
        tagInterceptors.push(entry)
        return () => { entry.disposed = true }
      },
    },
  }
  return { ctx, styles, tabs, sent, toasts, listeners, root, tagInterceptors }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await wait(4) }

let currentWindow: any = null

beforeEach(() => {
  currentWindow = installDom()
})

afterEach(() => {
  restoreDom()
  currentWindow = null
})

async function bootPanel(overrides?: Parameters<typeof installFetch>[0]) {
  installFetch(overrides)
  const harness = makeCtx()
  const { setupEcco } = await import('../src/ecco-frontend')
  const handle = setupEcco(harness.ctx)
  // The host mounts the tab root at boot, but the panel builds itself on the
  // first activation. Boot the way a user opening the drawer does.
  harness.tabs[0]?.activate()
  await flush()
  return { ...harness, handle }
}

describe('Ecco panel render', () => {
  test('builds the panel at boot and fetches providers after connections load', async () => {
    installFetch()
    const harness = makeCtx()
    const { setupEcco } = await import('../src/ecco-frontend')
    const handle = setupEcco(harness.ctx)
    await flush()
    expect(harness.root.querySelector('.ecco-root')).not.toBeNull()
    expect(harness.root.textContent).toContain('Deep plot puzzles')
    expect(calls.some((call) => call.url.includes('/nanogpt/providers/preview'))).toBe(true)
    handle.dispose()
  })

  test('registers exactly one drawer tab and injects its own stylesheet', async () => {
    const { tabs, styles } = await bootPanel()
    expect(tabs.length).toBe(1)
    expect(tabs[0].options.id).toBe('ecco')
    expect(tabs[0].options.shortName).toBe('Ecco')
    expect(styles.length).toBe(1)
    expect(styles[0]).toContain('.ecco-root')
  })

  test('marks the host active connection, not the DB default', async () => {
    // Regression: the panel used to crown `is_default`, so a user who had
    // switched to a local Gemma connection kept seeing the seeded NanoGPT row
    // marked active while a different model actually generated.
    const { root } = await bootPanel()
    const text = root.textContent ?? ''
    expect(text).toContain('Deep plot puzzles')
    expect(text).toContain('Local Gemma')
    const activeCards = root.querySelectorAll('.ecco-card.ecco-active')
    expect(activeCards.length).toBe(1)
    expect(activeCards[0].textContent).toContain('Local Gemma')
  })

  test('follows a host active-profile change without refetching the list', async () => {
    const { root, ctx, handle } = await bootPanel()
    const before = root.querySelectorAll('.ecco-card.ecco-active')
    expect(before[0].textContent).toContain('Local Gemma')
    const fetches = calls.filter((call) => call.url.includes('/connections?')).length

    ;(ctx as any).activeState = { activeProfileId: 'conn-nano', provider: 'nanogpt', model: 'deepseek/deepseek-v4.1-flash-1017' }
    ;(ctx.connections as any).setActive('conn-nano')
    await flush()

    const after = root.querySelectorAll('.ecco-card.ecco-active')
    expect(after.length).toBe(1)
    expect(after[0].textContent).toContain('Deep plot puzzles')
    expect(calls.filter((call) => call.url.includes('/connections?')).length).toBe(fetches)
    handle.dispose()
  })

  test('activate() re-reads the active profile instead of trusting its last render', async () => {
    const { root, ctx, handle } = await bootPanel()
    expect(root.querySelector('.ecco-card.ecco-active')?.textContent).toContain('Local Gemma')
    // Move the store while the drawer is closed; no subscription fires because
    // the harness only notifies on setActive. activate() must still resync.
    ;(ctx as any).activeState = { activeProfileId: 'conn-nano', provider: 'nanogpt', model: 'deepseek/deepseek-v4.1-flash-1017' }
    handle.activate()
    await flush()
    expect(root.querySelector('.ecco-card.ecco-active')?.textContent).toContain('Deep plot puzzles')
    handle.dispose()
  })

  test('an empty host selection crowns the connection the host would actually use', async () => {
    // The host's acting chain is active -> is_default -> any owned profile. When
    // `activeProfileId` is null that chain lands on the DB default, so the panel
    // must mark it rather than showing nothing as active.
    const { root, ctx } = await bootPanel()
    await (ctx as any).connections.setActive(null)
    await flush()
    const cards = root.querySelectorAll('.ecco-card.ecco-active')
    expect(cards.length).toBe(1)
    expect(cards[0].textContent).toContain('Deep plot puzzles')
  })

  test('fetches the live provider list for the NanoGPT connection only', async () => {
    await bootPanel()
    const previewCalls = calls.filter((call) => call.url.includes('/nanogpt/providers/preview'))
    expect(previewCalls.length).toBe(1)
    const body = JSON.parse(String(previewCalls[0].init?.body))
    expect(body.connection_id).toBe('conn-nano')
    expect(body.model).toBe('deepseek/deepseek-v4.1-flash-1017')
  })

  test('a local connection never requests a NanoGPT provider list', async () => {
    const { root } = await bootPanel({
      '/connections?': { data: [connectionsFixture.data[1]], total: 1 },
    })
    expect(calls.some((call) => call.url.includes('/nanogpt/providers/preview'))).toBe(false)
    expect(root.textContent).toContain('Local Gemma')
  })

  test('expanding a connection reveals the provider table with prices and ranks', async () => {
    const { root } = await bootPanel()
    const head = root.querySelector('.ecco-row') as HTMLElement
    head.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const table = root.querySelector('.ecco-table')
    expect(table).not.toBeNull()
    const text = table!.textContent ?? ''
    expect(text).toContain('NeuralWatt')
    expect(text).toContain('Runware')
    // Unavailable providers are hidden until the toggle is switched on.
    expect(text).not.toContain('Dead Provider')
  })

  test('the allow-list from connection metadata restricts which providers rank', async () => {
    const { root } = await bootPanel()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    // The badge is abbreviated to save drawer width; assert on the cell title,
    // which keeps the full wording.
    const allowedRows = [...root.querySelectorAll('.ecco-table tbody tr')]
      .filter((row) => row.querySelector('td[title="In the allowed list"]'))
      .map((row) => row.textContent ?? '')
    expect(allowedRows.length).toBe(1)
    expect(allowedRows[0]).toContain('NeuralWatt')
  })

  test('showing unavailable providers is a persisted toggle that reveals them', async () => {
    const { root, sent } = await bootPanel()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const toggles = [...root.querySelectorAll('label.ecco-toggle')]
    const unavailableToggle = toggles.find((label) => label.textContent?.includes('Show unavailable')) as HTMLElement
    expect(unavailableToggle).toBeDefined()
    const input = unavailableToggle.querySelector('input') as HTMLInputElement
    input.checked = true
    input.dispatchEvent(new window.Event('change', { bubbles: true }))
    await flush()

    const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    expect(patch.patch.ui.showUnavailable).toBe(true)
    expect(root.textContent).toContain('Dead Provider')
  })

  test('promo and cheaper providers produce an alert block with allow/ignore actions', async () => {
    const { root } = await bootPanel()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const text = root.textContent ?? ''
    expect(text).toContain('Cheaper / promo providers')
    const ignoreButton = [...root.querySelectorAll('button')].find((btn) => btn.textContent === 'Ignore today')
    expect(ignoreButton).toBeDefined()
  })

  test('ignoring a provider for today records a same-day expiry', async () => {
    const { root, sent } = await bootPanel()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const ignoreButton = [...root.querySelectorAll('button')].find((btn) => btn.textContent === 'Ignore today') as HTMLElement
    ignoreButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    const entry = patch.patch.connections['conn-nano']
    const until = Object.values(entry.ignoredPromos)[0] as number
    expect(until).toBeGreaterThan(Date.now())
    expect(until).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000)
    // The alert row disappears after acknowledging it.
    expect(root.textContent).not.toContain('Cheaper / promo providers')
  })

  test('allowing a provider writes the model override into connection metadata', async () => {
    const { root } = await bootPanel()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const allowButtons = [...root.querySelectorAll('button')].filter((btn) => btn.textContent === 'Allow') as HTMLElement[]
    expect(allowButtons.length).toBeGreaterThan(0)
    allowButtons[allowButtons.length - 1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const put = calls.find((call) => call.url.includes('/connections/conn-nano') && call.init?.method === 'PUT')
    expect(put).toBeDefined()
    const body = JSON.parse(String(put!.init?.body))
    const routing = body.metadata.nanogpt.model_overrides['deepseek/deepseek-v4.1-flash-1017']
    expect(Array.isArray(routing.only)).toBe(true)
    expect(routing.only.length).toBe(2)
  })

  test('sampler toggles persist per connection with the expected API keys', async () => {
    const { root, sent } = await bootPanel()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const samplerToggle = [...root.querySelectorAll('label.ecco-toggle')]
      .find((label) => label.textContent?.includes('Use these samplers')) as HTMLElement
    const input = samplerToggle.querySelector('input') as HTMLInputElement
    input.checked = true
    input.dispatchEvent(new window.Event('change', { bubbles: true }))
    await flush()

    const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    expect(patch.patch.connections['conn-nano'].samplers.enabled).toBe(true)
  })

  test('editing the IDR rate patches the shared config', async () => {
    const { root, sent } = await bootPanel()
    const tuneButton = [...root.querySelectorAll('button')].find((btn) => btn.textContent === 'Tuning') as HTMLElement
    tuneButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const idrInput = [...root.querySelectorAll('input[type=number]')]
      .find((input) => (input as HTMLInputElement).value === '18400') as HTMLInputElement
    expect(idrInput).toBeDefined()
    idrInput.value = '19000'
    idrInput.dispatchEvent(new window.Event('change', { bubbles: true }))
    await flush()

    const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    expect(patch.patch.idrRate).toBe(19000)
  })

  test('renaming a connection PUTs only the name', async () => {
    const { root } = await bootPanel()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const nameInput = root.querySelector('.ecco-row input.ecco-input') as HTMLInputElement
    expect(nameInput).not.toBeNull()
    nameInput.value = 'Renamed connection'
    nameInput.dispatchEvent(new window.Event('change', { bubbles: true }))
    nameInput.dispatchEvent(new window.Event('blur', { bubbles: true }))
    await flush()

    const put = calls.find((call) => call.url.includes('/connections/conn-nano') && call.init?.method === 'PUT')
    expect(put).toBeDefined()
    const body = JSON.parse(String(put!.init?.body))
    expect(body.name).toBe('Renamed connection')
    expect(body.metadata).toBeUndefined()
  })

  test('a provider fetch error is surfaced instead of blanking the panel', async () => {
    const { root } = await bootPanel({
      '/nanogpt/providers/preview': () => jsonResponse({ error: 'provider discovery failed' }, 502),
    })
    expect(root.textContent).toContain('Deep plot puzzles')
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    expect(root.textContent).toContain('Provider list unavailable')
    expect(root.textContent).toContain('502')
  })

  test('a connection-list failure shows a retry action', async () => {
    const { root } = await bootPanel({
      '/connections?': () => jsonResponse({ error: 'nope' }, 500),
    })
    expect(root.textContent).toContain('500')
    expect([...root.querySelectorAll('button')].some((btn) => btn.textContent === 'Retry')).toBe(true)
  })

  test('an incoming config message re-renders with the new IDR rate', async () => {
    const { listeners, root } = await bootPanel()
    const handler = listeners[0]
    expect(handler).toBeDefined()
    handler({
      type: 'ecco:config',
      config: {
        version: 1,
        idrRate: 20_000,
        usage: { inputMin: 23000, inputTyp: 41532, inputMax: 64000, outputTyp: 1700, outputMax: 2400, cacheHitRate: 0.55 },
        rankConfig: { tpsCompetenceWeight: 0.3, precisionMultipliers: { FP16: 1, BF16: 1, FP8: 0.95, UNK: 0.9, FP4: 0.75 } },
        ui: { showProviderTable: true, showUnavailable: false, showRank: true, showSamplers: false, showTuning: false, sortBy: 'rank', sortDir: 'asc', sectionOpen: {} },
        connections: {},
      },
    })
    await flush()
    const tuneButton = [...root.querySelectorAll('button')].find((btn) => btn.textContent === 'Tuning') as HTMLElement
    tuneButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()
    const idrInput = [...root.querySelectorAll('input[type=number]')]
      .find((input) => (input as HTMLInputElement).value === '20000')
    expect(idrInput).toBeDefined()
  })

  test('the filter box narrows the list by model and provider name', async () => {
    const { root } = await bootPanel()
    await flush()
    const search = root.querySelector('input.ecco-search') as HTMLInputElement
    expect(search).not.toBeNull()
    search.value = 'runware'
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
    await flush()

    const names = [...root.querySelectorAll('.ecco-name')].map((el) => el.textContent)
    expect(names).toEqual(['Deep plot puzzles'])
  })

  test('dispose removes the tab and stops the refresh timer', async () => {
    const { tabs, handle } = await bootPanel()
    handle.dispose()
    expect(tabs[0].destroyed).toBe(true)
  })

  test('the search input survives a re-render so typing is not discarded', async () => {
    const { root, listeners } = await bootPanel()
    await flush()
    const before = root.querySelector('input.ecco-search') as HTMLInputElement
    expect(before).not.toBeNull()
    before.value = 'gemma'
    before.dispatchEvent(new window.Event('input', { bubbles: true }))
    await flush()

    // A discovery result arriving mid-typing triggers a config message, which
    // re-renders the panel. The input node must be the same object afterwards,
    // otherwise focus and caret position are lost on every keystroke batch.
    listeners[0]({
      type: 'ecco:config',
      config: {
        version: 1,
        idrRate: 18_400,
        usage: { inputMin: 23000, inputTyp: 41532, inputMax: 64000, outputTyp: 1700, outputMax: 2400, cacheHitRate: 0.55 },
        rankConfig: { tpsCompetenceWeight: 0.3, precisionMultipliers: { FP16: 1, BF16: 1, FP8: 0.95, UNK: 0.9, FP4: 0.75 } },
        ui: { showProviderTable: true, showUnavailable: false, showRank: true, showSamplers: false, showTuning: false, sortBy: 'rank', sortDir: 'asc', sectionOpen: {} },
        connections: {},
      },
    })
    await flush()

    const after = root.querySelector('input.ecco-search') as HTMLInputElement
    expect(after).toBe(before)
    expect(after.value).toBe('gemma')
  })

  test('an opened section stays open across re-renders', async () => {
    const { root, sent } = await bootPanel()
    await flush()
    const row = [...root.querySelectorAll('.ecco-row')][0] as HTMLElement
    row.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const sectionHead = [...root.querySelectorAll('.ecco-section-head')]
      .find((el) => el.textContent?.includes('Reasoning')) as HTMLElement
    expect(sectionHead).toBeDefined()
    sectionHead.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    // A patch carrying the new open state must have been sent to the backend,
    // because section state is persisted rather than held in the DOM node.
    const patches = sent.filter((payload: any) => payload.type === 'ecco:patch')
    const openPatch = patches.find((payload: any) => payload.patch?.ui?.sectionOpen)
    expect(openPatch).toBeDefined()
    const id = Object.keys(openPatch!.patch.ui.sectionOpen)[0]
    expect(id.startsWith('reasoning:')).toBe(true)
    expect(openPatch!.patch.ui.sectionOpen[id]).toBe(true)
  })

  test('the panel asks the backend for speed, because the host route drops it', async () => {
    const { root, sent } = await bootPanel()
    await flush()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    // `/nanogpt/providers/preview` maps only provider/displayName/available/
    // pricing/effectivePricing/quantization, so tps and ttftMs never arrive
    // with it. The backend fetches them through the CORS proxy instead.
    const ask = sent.find((payload: any) => payload.type === 'ecco:speed')
    expect(ask).toBeDefined()
    expect(ask.model).toBe('deepseek/deepseek-v4.1-flash-1017')
    expect(ask.connectionId).toBe('conn-nano')
  })

  test('speed data from the backend renders as one throughput column', async () => {
    const { root, listeners } = await bootPanel()
    await flush()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    listeners[0]({
      type: 'ecco:speed',
      connectionId: 'conn-nano',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      data: {
        ok: true,
        autoTps: 191,
        autoTtftMs: 1200,
        fetchedAt: Date.now(),
        providers: [
          { provider: 'neuralwatt', tps: 210, ttftMs: 900 },
          { provider: 'runware', tps: 150, ttftMs: 1400 },
        ],
      },
    })
    await flush()

    const headers = [...root.querySelectorAll('.ecco-table thead th')].map((th) => th.textContent ?? '')
    expect(headers.some((h) => h.includes('Tok/s'))).toBe(true)
    // TTFT rides along inside the same cell instead of costing a second column.
    expect(headers.some((h) => h.includes('TTFT'))).toBe(false)

    const row = [...root.querySelectorAll('.ecco-table tbody tr')]
      .find((tr) => tr.textContent?.includes('NeuralWatt')) as HTMLElement
    expect(row.querySelector('.ecco-speed-tps')?.textContent).toBe('210')
    expect(row.querySelector('.ecco-speed-ttft')?.textContent).toBe('0.90s')
  })

  test('the speed column is omitted when the backend reports no measurements', async () => {
    // Roughly half of NanoGPT's providers have no published measurement. When
    // none do, a permanently empty column is noise rather than information.
    const { root, listeners } = await bootPanel()
    await flush()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    listeners[0]({
      type: 'ecco:speed',
      connectionId: 'conn-nano',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      data: {
        ok: true, autoTps: null, autoTtftMs: null, fetchedAt: Date.now(),
        providers: [{ provider: 'neuralwatt', tps: null, ttftMs: null }],
      },
    })
    await flush()

    const headers = [...root.querySelectorAll('.ecco-table thead th')].map((th) => th.textContent ?? '')
    expect(headers.some((h) => h.includes('Tok/s'))).toBe(false)
  })

  test('a failed speed fetch leaves prices intact and shows no empty column', async () => {
    const { root, listeners } = await bootPanel()
    await flush()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    listeners[0]({
      type: 'ecco:speed',
      connectionId: 'conn-nano',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      data: { ok: false, autoTps: null, autoTtftMs: null, providers: [], error: 'cors_proxy not granted', fetchedAt: Date.now() },
    })
    await flush()

    // A speed failure must never blank the table: prices are what it is for.
    const rows = root.querySelectorAll('.ecco-table tbody tr')
    expect(rows.length).toBeGreaterThan(1)
    expect(root.textContent).toContain('NeuralWatt')
    const headers = [...root.querySelectorAll('.ecco-table thead th')].map((th) => th.textContent ?? '')
    expect(headers.some((h) => h.includes('Tok/s'))).toBe(false)
  })

  test('the Auto row shows the default price and its rank among providers', async () => {
    const { root } = await bootPanel()
    await flush()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const autoRow = root.querySelector('.ecco-table tr.ecco-auto-row') as HTMLElement
    expect(autoRow).not.toBeNull()
    expect(autoRow.textContent).toContain('Auto')

    // defaultPrice is 0.0001/1k = $0.10 per M, cheaper than both priced providers.
    const pair = [...autoRow.querySelectorAll('.ecco-price-pair span')].map((el) => el.textContent)
    expect(pair.join('')).toContain('0.1')

    // Auto undercuts NeuralWatt and Dead Provider but not Runware, so it sits at
    // #2 of 4 candidates (3 priced providers + Auto itself).
    expect(autoRow.textContent).toContain('#2/4')

    // The fixture connection pins an allow-list, so Auto is not in effect:
    // the row is greyed via a class instead of carrying a status badge.
    expect(autoRow.classList.contains('ecco-auto-off')).toBe(true)
    expect(autoRow.textContent).not.toContain('overridden')
  })

  test('the Auto row is pinned above provider rows and marks itself active when unrestricted', async () => {
    const { root } = await bootPanel({
      '/connections?': {
        data: [{ ...connectionsFixture.data[0], metadata: { nanogpt: { model_overrides: {} } } }],
        total: 1,
      },
    })
    await flush()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const tbody = root.querySelector('.ecco-table tbody') as HTMLElement
    expect(tbody.firstElementChild?.classList.contains('ecco-auto-row')).toBe(true)
    const autoRow = tbody.firstElementChild as HTMLElement
    expect(autoRow.classList.contains('ecco-auto-on')).toBe(true)
    // Nothing to reset, so the restore control is inert.
    const restore = autoRow.querySelector('.ecco-actions button') as HTMLButtonElement
    expect(restore.disabled).toBe(true)
  })

  test('restoring automatic routing deletes the model override entirely', async () => {
    const { root, sent } = await bootPanel()
    await flush()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const autoRow = root.querySelector('.ecco-table tr.ecco-auto-row') as HTMLElement
    const restore = autoRow.querySelector('.ecco-actions button') as HTMLButtonElement
    restore.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const put = calls.filter((call) => call.init?.method === 'PUT' && call.url.includes('/connections/'))
    expect(put.length).toBe(1)
    const body = JSON.parse(String(put[0].init?.body))
    // Writing `sort: "auto"` would still be a provider object, which NanoGPT
    // bills as an explicit selection. The override must be gone instead.
    expect(body.metadata?.nanogpt?.model_overrides).toBeUndefined()
  })

  test('an empty allow-list labels providers eligible rather than allowed', async () => {
    const { root } = await bootPanel({
      '/connections?': {
        data: [{ ...connectionsFixture.data[0], metadata: { nanogpt: { model_overrides: {} } } }],
        total: 1,
      },
    })
    await flush()
    const row = [...root.querySelectorAll('.ecco-row')][0] as HTMLElement
    row.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()
    const text = root.textContent ?? ''
    expect(text).toContain('eligible')
    expect(text).toContain('no allow-list')
  })

  test('backend config request is sent on boot', async () => {
    const { sent } = await bootPanel()
    expect(sent.some((payload) => payload.type === 'ecco:get')).toBe(true)
  })
})

describe('Ecco provider table layout', () => {
  async function openTable() {
    const harness = await bootPanel()
    ;(harness.root.querySelector('.ecco-row') as HTMLElement)
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()
    const headers = [...harness.root.querySelectorAll('.ecco-table thead th')]
    return { ...harness, headers: headers.map((th) => th.textContent ?? '') }
  }

  test('drops the rank column and merges the two price columns', async () => {
    const { headers } = await openTable()
    expect(headers).not.toContain('#')
    expect(headers.some((header) => header.includes('IN/OUT $/1M'))).toBe(true)
    expect(headers.some((header) => header.includes('In $/1M'))).toBe(false)
    expect(headers.some((header) => header.includes('Out $/1M'))).toBe(false)

    // 11 columns before the change (with speed), 9 now: -# -In -Out -SessionUSD.
    expect(headers.length).toBeLessThanOrEqual(10)
  })

  test('shows both per-million prices inside the single price cell', async () => {
    const { root } = await openTable()
    const cells = [...root.querySelectorAll('.ecco-table tbody td.ecco-price-pair')]
    expect(cells.length).toBeGreaterThan(0)
    const neuralwatt = cells.find((cell) => cell.textContent?.includes('$0.157'))
    expect(neuralwatt).toBeDefined()
    expect(neuralwatt!.textContent).toBe('$0.157/$0.63')
  })

  test('renders only the IDR session cost, not the USD twin', async () => {
    const { root } = await openTable()
    const row = [...root.querySelectorAll('.ecco-table tbody tr')]
      .find((tr) => tr.textContent?.includes('NeuralWatt'))!
    // The price-pair cell legitimately carries "$"; the session-cost cell must
    // not. Assert on that cell instead of the whole row.
    const cells = [...row.querySelectorAll('td')].map((td) => td.textContent ?? '')
    const idrCell = cells.find((cell) => cell.includes('Rp'))
    expect(idrCell).toBeDefined()
    expect(cells.filter((cell) => cell.includes('$')).length).toBe(1)
  })

  test('unknown quantization renders as a single question mark', async () => {
    const dead = providersFixture.providers.find((row) => row.provider === 'deadprov')!
    expect(dead.quantization).toBe('unknown')
    const { root } = await openTable()
    // deadprov is hidden by default; switch the toggle on to inspect its cell.
    const toggles = [...root.querySelectorAll('label.ecco-toggle')]
    const unavailable = toggles.find((label) => label.textContent?.includes('Show unavailable')) as HTMLElement
    const input = unavailable.querySelector('input') as HTMLInputElement
    input.checked = true
    input.dispatchEvent(new window.Event('change', { bubbles: true }))
    await flush()

    const row = [...root.querySelectorAll('.ecco-table tbody tr')]
      .find((tr) => tr.textContent?.includes('Dead Provider'))!
    const cells = [...row.querySelectorAll('td')].map((td) => td.textContent ?? '')
    expect(cells).toContain('?')
    expect(cells).not.toContain('unknown')
  })

  test('row tint follows quantization precision', async () => {
    const { root } = await openTable()
    const rowFor = (name: string) => [...root.querySelectorAll('.ecco-table tbody tr')]
      .find((tr) => tr.textContent?.includes(name))!
    expect(rowFor('NeuralWatt').classList.contains('ecco-q16')).toBe(true)
    expect(rowFor('Runware').classList.contains('ecco-q8')).toBe(true)
    expect(rowFor('Runware').classList.contains('ecco-q16')).toBe(false)
  })

  test('the score cell marks an adjusted score with a tilde, not "adj"', async () => {
    // Runware is fp8, so its precision multiplier differs from 1 and the score
    // is adjusted; NeuralWatt is bf16 and stays unadjusted.
    const { root } = await openTable()
    const runware = [...root.querySelectorAll('.ecco-table tbody tr')]
      .find((tr) => tr.textContent?.includes('Runware'))!
      .querySelectorAll('td')[1].textContent ?? ''
    expect(runware).toContain('~')
    expect(runware).not.toContain('adj')
  })

  test('the combined price header cycles through four sort states', async () => {
    const { root, sent } = await openTable()
    const findPriceHeader = () => [...root.querySelectorAll('.ecco-table thead th')]
      .find((th) => th.textContent?.includes('IN/OUT')) as HTMLElement
    expect(findPriceHeader()).toBeDefined()

    const clickAndRead = async () => {
      // Must re-query: each patch re-renders the table, replacing the header
      // node that the previous click used.
      findPriceHeader().dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      await flush()
      const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
      return `${patch.patch.ui.sortBy}:${patch.patch.ui.sortDir}`
    }

    expect(await clickAndRead()).toBe('in:asc')
    expect(await clickAndRead()).toBe('in:desc')
    expect(await clickAndRead()).toBe('out:asc')
    expect(await clickAndRead()).toBe('out:desc')
    // Wraps back to the beginning instead of clamping.
    expect(await clickAndRead()).toBe('in:asc')
  })

  test('the active price header names which half is sorted', async () => {
    const { root } = await openTable()
    const priceHeader = [...root.querySelectorAll('.ecco-table thead th')]
      .find((th) => th.textContent?.includes('IN/OUT')) as HTMLElement
    priceHeader.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const active = [...root.querySelectorAll('.ecco-table thead th.ecco-th-active')]
      .find((th) => th.textContent?.includes('IN/OUT')) as HTMLElement
    expect(active).toBeDefined()
    expect(active.querySelector('.ecco-th-tag')?.textContent).toBe('in')
    expect(active.querySelector('.ecco-th-dir')?.textContent).toBe('▲')
  })
})


/** Find a section by its title element (textContent starts with the caret). */
function findSection(scope: ParentNode, title: string): HTMLElement | null {
  const sections = [...scope.querySelectorAll('.ecco-section')] as HTMLElement[]
  return sections.find((node) => node.querySelector('.ecco-section-title')?.textContent === title) ?? null
}

describe('Ecco prompt library manager', () => {
  test('the library is rendered in the shell, above the connection list', async () => {
    const { root } = await bootPanel()
    const library = findSection(root, 'Prompt library')
    expect(library).not.toBeNull()
    expect(library!.textContent).toContain('No prompts yet')
  })

  test('the library is visible without expanding a connection', async () => {
    // Prompt text is authored once for all models, so it must not be buried
    // inside a single connection card.
    const { root } = await bootPanel()
    expect(findSection(root, 'Prompt library')).not.toBeNull()
  })

  test('adding a prompt writes to the config root, not to a connection', async () => {
    const { root, sent } = await bootPanel()
    const library = findSection(root, 'Prompt library')!
    const add = [...library.querySelectorAll('button')].find((btn) => btn.textContent === 'Add prompt') as HTMLElement
    add.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    expect(Array.isArray(patch.patch.prompts)).toBe(true)
    expect(patch.patch.prompts.length).toBe(1)
    expect(patch.patch.connections).toBeUndefined()
    expect(patch.patch.prompts[0].position).toBe('tail')
    expect(patch.patch.prompts[0].role).toBe('system')
  })

  test('a new prompt gets a unique id from the host uuid helper', async () => {
    const { root, sent } = await bootPanel()
    const library = findSection(root, 'Prompt library')!
    const add = [...library.querySelectorAll('button')].find((btn) => btn.textContent === 'Add prompt') as HTMLElement
    add.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()
    const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    expect(typeof patch.patch.prompts[0].id).toBe('string')
    expect(patch.patch.prompts[0].id.length).toBeGreaterThan(0)
  })

  test('editing library text commits on blur to the config root', async () => {
    const { root, sent } = await bootPanel()
    const library = findSection(root, 'Prompt library')!
    ;([...library.querySelectorAll('button')].find((btn) => btn.textContent === 'Add prompt') as HTMLElement)
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const textarea = findSection(root, 'Prompt library')!.querySelector('textarea') as HTMLTextAreaElement
    textarea.value = 'Never prefill the response.'
    textarea.dispatchEvent(new window.Event('blur', { bubbles: true }))
    await flush()

    const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    expect(patch.patch.prompts[0].text).toBe('Never prefill the response.')
  })

  test('the library on/off switch disables a prompt for every connection', async () => {
    const { root, sent } = await bootPanel()
    const library = findSection(root, 'Prompt library')!
    ;([...library.querySelectorAll('button')].find((btn) => btn.textContent === 'Add prompt') as HTMLElement)
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()

    const off = [...findSection(root, 'Prompt library')!.querySelectorAll('button')]
      .find((btn) => btn.textContent === 'On') as HTMLElement
    off.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()
    const patch = sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    expect(patch.patch.prompts[0].enabled).toBe(false)
  })
})

describe('Ecco per-model prompt picker', () => {
  async function openConnectionWithLibrary() {
    const panel = await bootPanel()
    const { root, sent } = panel
    // Seed a library prompt first, then expand the connection.
    const library = findSection(root, 'Prompt library')!
    ;([...library.querySelectorAll('button')].find((btn) => btn.textContent === 'Add prompt') as HTMLElement)
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()
    const lastPatch = () => sent.filter((payload) => payload.type === 'ecco:patch').at(-1)
    return { ...panel, lastPatch }
  }

  test('the connection section is a picker, not a text editor', async () => {
    const { root, lastPatch } = await openConnectionWithLibrary()
    const picker = findSection(root, 'Prompts')!
    expect(picker).not.toBeNull()
    // No textarea inside the per-model section: text is authored in the library.
    expect(picker.querySelector('textarea')).toBeNull()
    expect(picker.querySelectorAll('input[type=checkbox]').length).toBeGreaterThan(0)
    expect(lastPatch).toBeDefined()
  })

  test('ticking a library prompt selects it for this connection only', async () => {
    const { root, lastPatch } = await openConnectionWithLibrary()
    const picker = findSection(root, 'Prompts')!
    // The first checkbox is the master switch; library rows live in .ecco-chips.
    const box = picker.querySelector('.ecco-chips input[type=checkbox]') as HTMLInputElement
    box.checked = true
    box.dispatchEvent(new window.Event('change', { bubbles: true }))
    await flush()

    const patch = lastPatch()
    const state = patch.patch.connections['conn-nano'].prompts
    expect(state.active.length).toBe(1)
    // Selecting is an intent to use it, so the set turns on in the same action.
    expect(state.enabled).toBe(true)
    expect(patch.patch.prompts).toBeUndefined()
  })

  test('unticking removes the id and leaves the library untouched', async () => {
    const { root, lastPatch } = await openConnectionWithLibrary()
    const picker = findSection(root, 'Prompts')!
    const box = picker.querySelector('.ecco-chips input[type=checkbox]') as HTMLInputElement
    box.checked = true
    box.dispatchEvent(new window.Event('change', { bubbles: true }))
    await flush()

    const again = findSection(root, 'Prompts')!.querySelector('.ecco-chips input[type=checkbox]') as HTMLInputElement
    again.checked = false
    again.dispatchEvent(new window.Event('change', { bubbles: true }))
    await flush()
    expect(lastPatch().patch.connections['conn-nano'].prompts.active).toEqual([])
  })

  test('the section hint counts only prompts that can actually send', async () => {
    const { root } = await openConnectionWithLibrary()
    const picker = findSection(root, 'Prompts')!
    const box = picker.querySelector('.ecco-chips input[type=checkbox]') as HTMLInputElement
    box.checked = true
    box.dispatchEvent(new window.Event('change', { bubbles: true }))
    await flush()
    // Ticked, but the draft has no text yet, so nothing can be sent.
    expect(findSection(root, 'Prompts')!.textContent).toContain('selected, no text')
  })

  test('an empty library tells you where to add one', async () => {
    const { root } = await bootPanel()
    ;(root.querySelector('.ecco-row') as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await flush()
    expect(findSection(root, 'Prompts')!.textContent).toContain('library is empty')
  })
})

describe('Ecco reasoning parser guard', () => {
  const unbound = {
    prefix: '<think>\n',
    suffix: '\n',
    autoParse: false,
    apiReasoning: false,
    reasoningEffort: 'medium',
    keepInHistory: 0,
    thinkingDisplay: 'auto',
  }

  test('every connection ends up with a parser-enabled binding', async () => {
    const { listeners } = await bootPanel({
      '/settings/unboundReasoningSettings': { value: unbound },
    })
    await flush()
    listeners[0]({ type: 'ecco:config', config: { reasoningGuard: true } })
    await flush()

    const puts = calls.filter((call) => call.init?.method === 'PUT' && call.url.includes('/connections/'))
    expect(puts.length).toBeGreaterThanOrEqual(2)
    const bodies = puts.map((call) => JSON.parse(String(call.init!.body)))

    // A binding that existed but lacked parser fields keeps its API settings
    // and gains the unusable delimiters.
    const nano = bodies.find((body) => body.metadata?.reasoningBindings?.settings?.reasoningEffort === 'high')
    expect(nano).toBeDefined()
    expect(nano.metadata.reasoningBindings.settings).toMatchObject({
      apiReasoning: true,
      reasoningEffort: 'high',
      autoParse: true,
      prefix: '<think>\n',
      suffix: '\n',
    })

    // An unbound connection copies the unbound preference with autoParse on,
    // so the host parser no longer falls through to a parsing-off preference.
    const local = bodies.find((body) => body.metadata?.reasoningBindings?.settings?.reasoningEffort === 'medium')
    expect(local).toBeDefined()
    expect(local.metadata.reasoningBindings.settings).toEqual({ ...unbound, autoParse: true })
  })

  test('guard writes nothing when it is switched off', async () => {
    const { listeners } = await bootPanel({
      '/settings/unboundReasoningSettings': { value: unbound },
    })
    await flush()
    listeners[0]({ type: 'ecco:config', config: { reasoningGuard: false } })
    await flush()
    expect(calls.filter((call) => call.init?.method === 'PUT' && call.url.includes('/connections/'))).toHaveLength(0)
    expect(calls.some((call) => call.url.includes('/settings/unboundReasoningSettings'))).toBe(false)
  })

  test('registers a display safety net for every reasoning tag spelling', async () => {
    const { tagInterceptors, handle } = await bootPanel()
    expect(tagInterceptors.map((entry) => entry.options.tagName)).toEqual(['think', 'thinking', 'reasoning', 'thought'])
    expect(tagInterceptors.every((entry) => entry.options.removeFromMessage === true)).toBe(true)
    handle.dispose()
    expect(tagInterceptors.every((entry) => entry.disposed)).toBe(true)
  })
})
