/**
 * Backend smoke tests: config ownership and the sampler interceptor.
 *
 * The interceptor is the load-bearing part of the feature — if it stops
 * returning `parameters`, per-connection samplers silently stop applying and
 * the preset quietly takes over again. These tests pin that contract.
 */
import { describe, expect, test } from 'bun:test'
import { installEccoBackend } from '../src/ecco-backend'

interface Harness {
  spindle: any
  stored: Map<string, string>
  interceptor: ((messages: any[], context: any) => Promise<any>) | null
  interceptorPriority: number | null
  frontendHandler: ((payload: any, userId: string) => void) | null
  frontendSends: any[]
  toasts: any[]
  writable: () => Map<string, string>
}

function makeHarness(initial: Record<string, unknown> = {}): Harness {
  const stored = new Map<string, string>()
  for (const [key, value] of Object.entries(initial)) stored.set(key, JSON.stringify(value))
  const harness: Harness = {
    stored,
    interceptor: null,
    interceptorPriority: null,
    frontendHandler: null,
    frontendSends: [],
    toasts: [],
    writable: () => stored,
    spindle: {
      log: { info: () => {} },
      storage: {
        // Mirrors the host: a read or parse failure returns the fallback only
        // when one was supplied, otherwise it throws.
        getJson: async (path: string, options?: { fallback?: unknown }) => {
          try {
            return JSON.parse(stored.get(path) ?? '')
          } catch {
            if (options && 'fallback' in options) return options.fallback
            throw new Error(`Failed to parse JSON from ${path}`)
          }
        },
        setJson: async (path: string, value: unknown) => { stored.set(path, JSON.stringify(value)) },
      },
      registerInterceptor: (handler: any, priority: number) => {
        harness.interceptor = handler
        harness.interceptorPriority = priority
        return () => { harness.interceptor = null }
      },
      onFrontendMessage: (handler: any) => {
        harness.frontendHandler = handler
        return () => { harness.frontendHandler = null }
      },
      sendToFrontend: (payload: any) => { harness.frontendSends.push(payload) },
      toast: { error: (message: string) => harness.toasts.push(message), info: () => {} },
      ui: { openDrawerTab: async () => {} },
    },
  }
  return harness
}

const context = (connectionId: string | null) => ({
  mainDispatch: { descriptor: connectionId ? { connectionId } : null },
})

const messages = [{ role: 'user', content: 'hi' }]

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('ecco backend interceptor', () => {
  test('registers a generation_parameters-capable interceptor', async () => {
    const harness = makeHarness()
    installEccoBackend(harness.spindle)
    await settle()
    expect(harness.interceptor).not.toBeNull()
    expect(harness.interceptorPriority).toBe(120)
  })

  test('a connection with no sampler config returns the messages untouched', async () => {
    const harness = makeHarness()
    installEccoBackend(harness.spindle)
    await settle()
    const result = await harness.interceptor!(messages, context('conn-a'))
    // A bare array means "no parameter override" — the preset stays in charge.
    expect(Array.isArray(result)).toBe(true)
    expect(result).toBe(messages)
  })

  test('enabled samplers return parameters alongside the messages', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        connections: { 'conn-a': { samplers: { enabled: true, temperature: 0.7, maxTokens: 2048 } } },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()
    const result = await harness.interceptor!(messages, context('conn-a'))
    expect(Array.isArray(result)).toBe(false)
    expect(result.messages).toBe(messages)
    expect(result.parameters).toEqual({ temperature: 0.7, max_tokens: 2048 })
  })

  test('samplers are scoped to their own connection', async () => {
    const harness = makeHarness({
      'ecco.json': { version: 1, connections: { 'conn-a': { samplers: { enabled: true, temperature: 0.7 } } } },
    })
    installEccoBackend(harness.spindle)
    await settle()
    expect(Array.isArray(await harness.interceptor!(messages, context('conn-b')))).toBe(true)
    expect(Array.isArray(await harness.interceptor!(messages, context(null)))).toBe(true)
    expect(Array.isArray(await harness.interceptor!(messages, {}))).toBe(true)
  })

  test('a disabled sampler set never overrides the preset', async () => {
    const harness = makeHarness({
      'ecco.json': { version: 1, connections: { 'conn-a': { samplers: { enabled: false, temperature: 0.7 } } } },
    })
    installEccoBackend(harness.spindle)
    await settle()
    expect(Array.isArray(await harness.interceptor!(messages, context('conn-a')))).toBe(true)
  })

  test('an excluded provider never receives sampler parameters', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        samplerExcludedProviders: ['subq'],
        connections: { 'conn-subq': { samplers: { enabled: true, temperature: 0.7 } } },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()
    const subqContext = { mainDispatch: { descriptor: { connectionId: 'conn-subq', provider: 'subq' } } }
    expect(Array.isArray(await harness.interceptor!(messages, subqContext))).toBe(true)

    // The same connection id under an allowed provider does get the override.
    const nanoContext = { mainDispatch: { descriptor: { connectionId: 'conn-subq', provider: 'nanogpt' } } }
    const applied = await harness.interceptor!(messages, nanoContext)
    expect(applied.parameters).toEqual({ temperature: 0.7 })
  })

  test('corrupt config degrades to "no overrides" rather than throwing', async () => {
    const harness = makeHarness()
    harness.stored.set('ecco.json', '{not json')
    installEccoBackend(harness.spindle)
    await settle()
    const result = await harness.interceptor!(messages, context('conn-a'))
    expect(Array.isArray(result)).toBe(true)
  })
})

describe('ecco backend prompt delta', () => {
  /** A prompt in the shape assembly emits: system blocks, turns, post-history. */
  const assembled = [
    { role: 'system', content: 'preset main' },
    { role: 'user', content: 'turn 1', __isChatHistory: true },
    { role: 'assistant', content: 'reply 1', __isChatHistory: true },
    { role: 'system', content: 'post-history' },
  ]

  const promptContext = (connectionId: string | null, extra: Record<string, unknown> = {}) => ({
    mainDispatch: { descriptor: connectionId ? { connectionId, ...extra } : null },
  })

  /** Library entry + the selection that uses it. */
  const withPrompt = (item: Record<string, unknown>, active = [String(item.id)]) => ({
    version: 1,
    prompts: [item],
    connections: { 'conn-a': { prompts: { enabled: true, active } } },
  })

  test('no prompt config leaves the message array untouched by identity', async () => {
    const harness = makeHarness()
    installEccoBackend(harness.spindle)
    await settle()
    const result = await harness.interceptor!(assembled, promptContext('conn-a'))
    expect(Array.isArray(result)).toBe(true)
    expect(result).toBe(assembled)
  })

  test('a disabled selection is not applied even with ids selected', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        prompts: [{ id: 'p1', text: 'hidden', position: 'tail', enabled: true }],
        connections: { 'conn-a': { prompts: { enabled: false, active: ['p1'] } } },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()
    expect(Array.isArray(await harness.interceptor!(assembled, promptContext('conn-a')))).toBe(true)
  })

  test('a selected library prompt is appended and reported in breakdown', async () => {
    const harness = makeHarness({
      'ecco.json': withPrompt({ id: 'p1', label: 'Anti-prefill', text: 'Do not prefill.', position: 'tail', role: 'system', enabled: true }),
    })
    installEccoBackend(harness.spindle)
    await settle()
    const result = await harness.interceptor!(assembled, promptContext('conn-a'))
    expect(Array.isArray(result)).toBe(false)
    expect(result.messages).toHaveLength(5)
    expect(result.messages.at(-1)).toEqual({ role: 'system', content: 'Do not prefill.' })
    // The breakdown is what makes an injected prompt visible in Dry Run. It is
    // not gated by the generation_parameters permission, only `parameters` is.
    expect(result.breakdown).toEqual([{ messageIndex: 4, name: 'Anti-prefill' }])
    expect(result.parameters).toBeUndefined()
  })

  test('a library prompt not selected by this connection is not sent', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        prompts: [
          { id: 'mine', text: 'mine', position: 'tail', enabled: true },
          { id: 'other', text: 'other', position: 'tail', enabled: true },
        ],
        connections: { 'conn-a': { prompts: { enabled: true, active: ['mine'] } } },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()
    const result = await harness.interceptor!(assembled, promptContext('conn-a'))
    const contents = result.messages.map((m: any) => m.content)
    expect(contents).toContain('mine')
    expect(contents).not.toContain('other')
  })

  test('the library off-switch beats a connection selection', async () => {
    const harness = makeHarness({
      'ecco.json': withPrompt({ id: 'p1', text: 'disabled in library', position: 'tail', enabled: false }),
    })
    installEccoBackend(harness.spindle)
    await settle()
    expect(Array.isArray(await harness.interceptor!(assembled, promptContext('conn-a')))).toBe(true)
  })

  test('one library edit changes the prompt for every connection using it', async () => {
    // The whole reason the library exists: no per-model copies to drift apart.
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        prompts: [{ id: 'shared', text: 'v1', position: 'tail', enabled: true }],
        connections: {
          'conn-a': { prompts: { enabled: true, active: ['shared'] } },
          'conn-b': { prompts: { enabled: true, active: ['shared'] } },
        },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()

    harness.frontendHandler!({
      type: 'ecco:patch',
      patch: { prompts: [{ id: 'shared', text: 'v2', position: 'tail', enabled: true }] },
    }, 'user-1')
    await settle()

    const a = await harness.interceptor!(assembled, promptContext('conn-a'))
    const b = await harness.interceptor!(assembled, promptContext('conn-b'))
    expect(a.messages.at(-1).content).toBe('v2')
    expect(b.messages.at(-1).content).toBe('v2')
  })

  test('prompts and samplers arrive together in one result', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        prompts: [{ id: 'p1', text: 'extra', position: 'head', role: 'system', enabled: true }],
        connections: {
          'conn-a': {
            samplers: { enabled: true, temperature: 0.4 },
            prompts: { enabled: true, active: ['p1'] },
          },
        },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()
    const result = await harness.interceptor!(assembled, promptContext('conn-a'))
    expect(result.parameters).toEqual({ temperature: 0.4 })
    expect(result.messages[0]).toEqual({ role: 'system', content: 'extra' })
    expect(result.breakdown).toHaveLength(1)
  })

  test('the model and provider are available to prompt substitutions', async () => {
    const harness = makeHarness({
      'ecco.json': withPrompt({
        id: 'p1',
        text: 'model={{model}} provider={{provider}}',
        position: 'tail',
        enabled: true,
      }),
    })
    installEccoBackend(harness.spindle)
    await settle()
    const result = await harness.interceptor!(
      assembled,
      promptContext('conn-a', { model: 'deepseek-v4', provider: 'nanogpt' }),
    )
    expect(result.messages.at(-1).content).toBe('model=deepseek-v4 provider=nanogpt')
  })

  test('prompts are scoped to their own connection', async () => {
    const harness = makeHarness({
      'ecco.json': withPrompt({ id: 'p1', text: 'only for a', position: 'tail', enabled: true }),
    })
    installEccoBackend(harness.spindle)
    await settle()
    expect(Array.isArray(await harness.interceptor!(assembled, promptContext('conn-b')))).toBe(true)
    expect(Array.isArray(await harness.interceptor!(assembled, promptContext(null)))).toBe(true)
  })

  test('a patch can add a selection without dropping samplers', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        prompts: [{ id: 'p1', text: 'added', position: 'tail', enabled: true }],
        connections: { 'conn-a': { samplers: { enabled: true, temperature: 0.2 } } },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()

    harness.frontendHandler!({
      type: 'ecco:patch',
      patch: {
        connections: {
          'conn-a': {
            samplers: { enabled: true, temperature: 0.2 },
            prompts: { enabled: true, active: ['p1'] },
          },
        },
      },
    }, 'user-1')
    await settle()

    const result = await harness.interceptor!(assembled, promptContext('conn-a'))
    expect(result.parameters).toEqual({ temperature: 0.2 })
    expect(result.messages.at(-1).content).toBe('added')
  })

  test('a stale selection id for a deleted prompt is harmless', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        prompts: [],
        connections: { 'conn-a': { prompts: { enabled: true, active: ['deleted'] } } },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()
    expect(Array.isArray(await harness.interceptor!(assembled, promptContext('conn-a')))).toBe(true)
  })
})

describe('ecco backend config messaging', () => {
  test('ecco:get replies with the normalized config', async () => {
    const harness = makeHarness({ 'ecco.json': { idrRate: 20_000 } })
    installEccoBackend(harness.spindle)
    await settle()
    harness.frontendHandler!({ type: 'ecco:get' }, 'user-1')
    await settle()

    const reply = harness.frontendSends.filter((payload) => payload.type === 'ecco:config').at(-1)
    expect(reply).toBeDefined()
    expect(reply.config.idrRate).toBe(20_000)
    // Defaults fill in for everything the file omitted.
    expect(reply.config.usage.inputTyp).toBe(41_532)
  })

  test('a patch merges per-connection state without dropping the other entries', async () => {
    const harness = makeHarness({
      'ecco.json': {
        connections: {
          'conn-a': { samplers: { enabled: true, temperature: 0.3 } },
          'conn-b': { samplers: { enabled: true, temperature: 0.9 } },
        },
      },
    })
    installEccoBackend(harness.spindle)
    await settle()

    harness.frontendHandler!({
      type: 'ecco:patch',
      patch: { connections: { 'conn-b': { samplers: { enabled: true, temperature: 1.1 } } } },
    }, 'user-1')
    await settle()

    const result = await harness.interceptor!(messages, context('conn-a'))
    expect(result.parameters).toEqual({ temperature: 0.3 })
    const updated = await harness.interceptor!(messages, context('conn-b'))
    expect(updated.parameters).toEqual({ temperature: 1.1 })
  })

  test('a patch persists to storage', async () => {
    const harness = makeHarness()
    installEccoBackend(harness.spindle)
    await settle()
    harness.frontendHandler!({ type: 'ecco:patch', patch: { idrRate: 19_500 } }, 'user-1')
    await new Promise((resolve) => setTimeout(resolve, 700))

    const persisted = JSON.parse(harness.stored.get('ecco.json')!)
    expect(persisted.idrRate).toBe(19_500)
  })

  test('settings survive a reload (config is re-read on a fresh install)', async () => {
    const harness = makeHarness({
      'ecco.json': { version: 1, connections: { 'conn-a': { samplers: { enabled: true, topP: 0.85 } } } },
    })
    installEccoBackend(harness.spindle)
    await settle()

    const second = makeHarness(Object.fromEntries([...harness.stored].map(([key, value]) => [key, JSON.parse(value)])))
    installEccoBackend(second.spindle)
    await settle()
    const result = await second.interceptor!(messages, context('conn-a'))
    expect(result.parameters).toEqual({ top_p: 0.85 })
  })

  test('ignores unknown payloads instead of throwing', async () => {
    const harness = makeHarness()
    installEccoBackend(harness.spindle)
    await settle()
    expect(() => harness.frontendHandler!({ type: 'nope' }, 'user-1')).not.toThrow()
    await settle()
  })

  test('the Proofsheet hidden-book reply carries both names and ids', async () => {
    const harness = makeHarness()
    harness.spindle.cors = async () => ({
      status: 200,
      body: JSON.stringify({
        hiddenBooks: [
          { id: 'book-1', name: 'Book One' },
          { id: 'book-2', name: 'Book Two' },
        ],
      }),
    })
    installEccoBackend(harness.spindle)
    await settle()

    harness.frontendHandler!({ type: 'ecco:hidden-books', requestId: 42 }, 'user-1')
    await settle()

    expect(harness.frontendSends).toContainEqual({
      type: 'ecco:hidden-books',
      requestId: 42,
      hidden: ['Book One', 'Book Two'],
      hiddenIds: ['book-1', 'book-2'],
    })
  })
})

describe('ecco command registration', () => {
  test('exposes the open command and reports handled ids', async () => {
    const harness = makeHarness()
    const handle = installEccoBackend(harness.spindle)
    await settle()
    expect(handle.commands.map((command) => command.id)).toEqual(['ecco.open'])
    expect(await handle.invoke('ecco.open', harness.spindle)).toBe(true)
    expect(await handle.invoke('something-else', harness.spindle)).toBe(false)
  })
})
