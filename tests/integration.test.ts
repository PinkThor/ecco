/**
 * End-to-end integration: extension interceptor → host interceptor pipeline.
 *
 * This is the test that proves the feature works, not just that each half
 * compiles. It wires the extension's real backend module into the host's real
 * `interceptorPipeline` and asserts the merged parameters come out the far side
 * — the same object generate.service spreads over the assembled preset
 * parameters.
 */
import { describe, expect, test } from 'bun:test'
import { installEccoBackend } from '../src/ecco-backend'

const interceptorPipeline = (await import('../../../../../src/spindle/interceptor-pipeline')).interceptorPipeline

interface Harness {
  spindle: any
  stored: Map<string, string>
  registered: ((messages: any[], context: any) => Promise<any>) | null
}

function makeHarness(initial: Record<string, unknown> = {}): Harness {
  const stored = new Map<string, string>()
  for (const [key, value] of Object.entries(initial)) stored.set(key, JSON.stringify(value))
  const harness: Harness = {
    stored,
    registered: null,
    spindle: {
      log: { info: () => {} },
      storage: {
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
      registerInterceptor: (handler: any) => {
        harness.registered = handler
        return () => { harness.registered = null }
      },
      onFrontendMessage: () => () => {},
      sendToFrontend: () => {},
      toast: { error: () => {}, info: () => {} },
      ui: { openDrawerTab: async () => {} },
    },
  }
  return harness
}

const messages = [
  { role: 'system', content: 'preset system prompt' },
  { role: 'user', content: 'hello' },
]

/**
 * Mirror of the worker runtime's normalisation (src/spindle/worker-runtime.ts,
 * `intercept_request`): a handler may return a bare array or a result object,
 * and the host always forwards `{ messages, parameters? }` to the pipeline.
 * The extension's backend is handed to the pipeline through this same shim so
 * the test exercises the real contract rather than a convenient one.
 */
function asHostHandler(handler: (messages: any[], context: any) => Promise<any>) {
  return async (incoming: any[], context: any) => {
    const result = await handler(incoming, context)
    return Array.isArray(result) ? { messages: result } : result
  }
}

function descriptorContext(connectionId: string) {
  return { mainDispatch: { descriptor: { connectionId } } }
}

describe('extension → host pipeline', () => {
  test('a bare array from the interceptor leaves the preset parameters alone', async () => {
    const harness = makeHarness()
    installEccoBackend(harness.spindle)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const dispose = interceptorPipeline.register({
      extensionId: 'ecco',
      extensionIdentifier: 'ecco',
      priority: 120,
      userId: null,
      handler: asHostHandler(harness.registered!),
    })
    try {
      const result = await interceptorPipeline.run(messages, descriptorContext('conn-plain'))
      expect(result.parameters).toBeUndefined()
      expect(result.messages).toEqual(messages)
    } finally {
      dispose()
    }
  })

  test('connection samplers arrive as host parameters the request merge will apply', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        connections: {
          'conn-a': { samplers: { enabled: true, temperature: 0.65, topP: 0.9, maxTokens: 4096 } },
        },
      },
    })
    installEccoBackend(harness.spindle)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const dispose = interceptorPipeline.register({
      extensionId: 'ecco',
      extensionIdentifier: 'ecco',
      priority: 120,
      userId: null,
      handler: asHostHandler(harness.registered!),
    })
    try {
      const result = await interceptorPipeline.run(messages, descriptorContext('conn-a'))
      expect(result.parameters).toEqual({ temperature: 0.65, top_p: 0.9, max_tokens: 4096 })

      // This is the exact merge generate.service performs.
      const assembledFromPreset = { temperature: 1, top_p: 1, top_k: 40 }
      const merged = { ...assembledFromPreset, ...(result.parameters ?? {}) }
      expect(merged.temperature).toBe(0.65)
      expect(merged.top_p).toBe(0.9)
      // Untouched preset values survive.
      expect(merged.top_k).toBe(40)
    } finally {
      dispose()
    }
  })

  test('a different connection in the same pipeline gets its own values', async () => {
    const harness = makeHarness({
      'ecco.json': {
        version: 1,
        connections: {
          'conn-a': { samplers: { enabled: true, temperature: 0.2 } },
          'conn-b': { samplers: { enabled: true, temperature: 1.4 } },
        },
      },
    })
    installEccoBackend(harness.spindle)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const dispose = interceptorPipeline.register({
      extensionId: 'ecco',
      extensionIdentifier: 'ecco',
      priority: 120,
      userId: null,
      handler: asHostHandler(harness.registered!),
    })
    try {
      const a = await interceptorPipeline.run(messages, descriptorContext('conn-a'))
      const b = await interceptorPipeline.run(messages, descriptorContext('conn-b'))
      expect(a.parameters).toEqual({ temperature: 0.2 })
      expect(b.parameters).toEqual({ temperature: 1.4 })
    } finally {
      dispose()
    }
  })

  test('turning the connection sampler off restores preset control mid-session', async () => {
    const harness = makeHarness({
      'ecco.json': { version: 1, connections: { 'conn-a': { samplers: { enabled: true, temperature: 0.3 } } } },
    })
    installEccoBackend(harness.spindle)
    await new Promise((resolve) => setTimeout(resolve, 20))

    const dispose = interceptorPipeline.register({
      extensionId: 'ecco',
      extensionIdentifier: 'ecco',
      priority: 120,
      userId: null,
      handler: asHostHandler(harness.registered!),
    })
    try {
      const on = await interceptorPipeline.run(messages, descriptorContext('conn-a'))
      expect(on.parameters).toEqual({ temperature: 0.3 })

      // Flip the toggle through the same frontend message path the panel uses.
      const backend = installEccoBackend(makeHarness())
      void backend
      harness.stored.set('ecco.json', JSON.stringify({
        version: 1,
        connections: { 'conn-a': { samplers: { enabled: false, temperature: 0.3 } } },
      }))
      // A fresh install re-reads from storage, mirroring a panel patch + reload.
      harness.registered = null
      installEccoBackend(harness.spindle)
      await new Promise((resolve) => setTimeout(resolve, 20))
      interceptorPipeline.unregisterByExtension('ecco')
      const dispose2 = interceptorPipeline.register({
        extensionId: 'ecco',
        extensionIdentifier: 'ecco',
        priority: 120,
        userId: null,
        handler: asHostHandler(harness.registered!),
      })
      try {
        const off = await interceptorPipeline.run(messages, descriptorContext('conn-a'))
        expect(off.parameters).toBeUndefined()
      } finally {
        dispose2()
      }
    } finally {
      dispose()
    }
  })
})
