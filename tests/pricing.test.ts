import { describe, expect, test } from 'bun:test'
import fixture from './fixture.json'
import {
  DEFAULT_RANK_CONFIG,
  DEFAULT_USAGE,
  allowedAverageCost,
  formatIdr,
  perMillion,
  precisionClass,
  precisionMultiplier,
  quantizationTier,
  rankModels,
  rankProviders,
  sessionCostUsd,
  toIdr,
  type ProviderRow,
} from '../src/pricing'
import { DEFAULT_SAMPLER_EXCLUDED_PROVIDERS, defaultConfig, isSamplerExcluded, normalizeConfig, normalizeSamplers, samplerParameters, samplersFor } from '../src/ecco-config'

const rows: ProviderRow[] = (fixture.rows as any[]).map((row) => ({
  provider: row.provider,
  available: row.available,
  quantization: row.quantization ?? undefined,
  tps: row.tps ?? null,
  promoDiscountPct: row.promoDiscountPct ?? null,
  pricing: row.in1k === null || row.out1k === null
    ? undefined
    : {
      inputPer1kTokens: row.in1k,
      outputPer1kTokens: row.out1k,
      ...(row.cache1k === null ? {} : { cacheReadInputPer1kTokens: row.cache1k }),
    },
}))

describe('quantization buckets', () => {
  test('maps documented quantization strings onto multiplier buckets', () => {
    expect(precisionClass('fp16')).toBe('FP16')
    expect(precisionClass('bf16')).toBe('BF16')
    expect(precisionClass('fp8')).toBe('FP8')
    expect(precisionClass('mxfp4')).toBe('FP4')
    expect(precisionClass('unknown')).toBe('UNK')
    expect(precisionClass(undefined)).toBe('UNK')
  })

  test('applies the configured multipliers', () => {
    expect(precisionMultiplier('fp16', DEFAULT_RANK_CONFIG)).toBe(1)
    expect(precisionMultiplier('bf16', DEFAULT_RANK_CONFIG)).toBe(1)
    expect(precisionMultiplier('fp8', DEFAULT_RANK_CONFIG)).toBe(0.95)
    expect(precisionMultiplier('fp4', DEFAULT_RANK_CONFIG)).toBe(0.75)
    expect(precisionMultiplier('unknown', DEFAULT_RANK_CONFIG)).toBe(0.9)
  })

  test('orders colour tiers by bit width, finer than the multiplier buckets', () => {
    expect(quantizationTier('fp32')).toBe('Q32')
    expect(quantizationTier('bf16')).toBe('Q16')
    expect(quantizationTier('fp16')).toBe('Q16')
    expect(quantizationTier('fp8')).toBe('Q8')
    expect(quantizationTier('int8')).toBe('Q8')
    expect(quantizationTier('fp6')).toBe('Q6')
    expect(quantizationTier('fp4')).toBe('Q4')
    expect(quantizationTier('nvfp4')).toBe('Q4')
    expect(quantizationTier('int4')).toBe('Q4')
    expect(quantizationTier('unknown')).toBe('QUNK')
    expect(quantizationTier(undefined)).toBe('QUNK')
  })
})

describe('session cost', () => {
  test('bills the cached share at the cache rate when the provider publishes one', () => {
    // 1000 input tokens, 55% cached at 1/10 the input rate, 0 output.
    const price = { inputPer1kTokens: 0.001, outputPer1kTokens: 0.002, cacheReadInputPer1kTokens: 0.0001 }
    const cost = sessionCostUsd(price, 1000, 0, 0.55)!
    // 450 full + 550 at 0.1 => 450 + 55 = 505 units of 0.001/1000
    expect(cost).toBeCloseTo(505 * 0.001 / 1000, 10)
  })

  test('falls back to full input price when no cache rate is advertised', () => {
    const price = { inputPer1kTokens: 0.001, outputPer1kTokens: 0.002 }
    expect(sessionCostUsd(price, 1000, 0, 0.55)).toBeCloseTo(0.001, 10)
  })

  test('returns null when the row has no usable price', () => {
    expect(sessionCostUsd(undefined, 1000, 100, 0.5)).toBeNull()
    expect(sessionCostUsd({ inputPer1kTokens: 0.001 }, 1000, 100, 0.5)).toBeNull()
  })

  test('is monotonic in cache hit rate', () => {
    const price = { inputPer1kTokens: 0.001, outputPer1kTokens: 0.002, cacheReadInputPer1kTokens: 0.00001 }
    const none = sessionCostUsd(price, 40_000, 1_700, 0)!
    const half = sessionCostUsd(price, 40_000, 1_700, 0.55)!
    const all = sessionCostUsd(price, 40_000, 1_700, 1)!
    expect(none).toBeGreaterThan(half)
    expect(half).toBeGreaterThan(all)
  })
})

describe('provider ranking on real NanoGPT data', () => {
  test('ranks every allowed provider and leaves outsiders unranked', () => {
    const ranked = rankProviders(rows, [], DEFAULT_RANK_CONFIG, { autoTps: fixture.autoTps })
    const rankedRows = ranked.filter((row) => row.rank !== null)
    expect(rankedRows.length).toBeGreaterThan(0)
    // Ranks are dense and start at 1.
    const ranks = rankedRows.map((row) => row.rank!).sort((a, b) => a - b)
    expect(ranks[0]).toBe(1)
    expect(ranks).toEqual(Array.from({ length: ranks.length }, (_, i) => i + 1))
  })

  test('unavailable providers are never ranked', () => {
    const ranked = rankProviders(rows, [], DEFAULT_RANK_CONFIG, { autoTps: fixture.autoTps })
    for (const row of ranked) {
      if (row.available === false) expect(row.rank).toBeNull()
    }
  })

  test('restricting the allow-list restricts the rank set', () => {
    const allowed = ['neuralwatt', 'ambient', 'fiftyx']
    const ranked = rankProviders(rows, allowed, DEFAULT_RANK_CONFIG, { autoTps: fixture.autoTps })
    const rankedProviders = ranked.filter((row) => row.rank !== null).map((row) => row.provider).sort()
    expect(rankedProviders).toEqual([...allowed].sort())
  })

  test('an allow-list naming nothing present falls back to scoring everything', () => {
    const ranked = rankProviders(rows, ['provider-that-does-not-exist'], DEFAULT_RANK_CONFIG, { autoTps: fixture.autoTps })
    expect(ranked.some((row) => row.rank !== null)).toBe(true)
  })

  test('flags a cheaper provider outside the allow-list', () => {
    // Take the two most expensive available providers as the "allowed" set so a
    // cheaper outsider is guaranteed to exist.
    const priced = rankProviders(rows, [], DEFAULT_RANK_CONFIG, { autoTps: fixture.autoTps })
      .filter((row) => row.available !== false && row.cost)
      .sort((a, b) => (b.cost!.typ) - (a.cost!.typ))
    const allowed = priced.slice(0, 2).map((row) => row.provider)
    const reranked = rankProviders(rows, allowed, DEFAULT_RANK_CONFIG, { autoTps: fixture.autoTps })
    const alerts = reranked.filter((row) => row.cheaperThanAllowed)
    expect(alerts.length).toBeGreaterThan(0)
    for (const alert of alerts) expect(allowed).not.toContain(alert.provider)
  })

  test('promo flag comes from the promo discount field', () => {
    const ranked = rankProviders(rows, [], DEFAULT_RANK_CONFIG, { autoTps: fixture.autoTps })
    for (const row of ranked) {
      expect(row.promo).toBe((row.promoDiscountPct ?? 0) > 0)
    }
    expect(ranked.some((row) => row.promo)).toBe(true)
  })

  test('speed weight 0 ignores throughput entirely', () => {
    const noSpeed = rankProviders(rows, [], { ...DEFAULT_RANK_CONFIG, tpsCompetenceWeight: 0 }, { autoTps: fixture.autoTps })
    for (const row of noSpeed) {
      if (row.score === null) continue
      expect(row.score).toBeCloseTo((row.competence ?? 0) * row.precisionMult, 10)
      expect(row.competence).toBeCloseTo(row.priceScore ?? 0, 10)
    }
  })

  test('average cost uses only ranked (allowed) providers', () => {
    const allowed = ['neuralwatt', 'fiftyx']
    const ranked = rankProviders(rows, allowed, DEFAULT_RANK_CONFIG, { autoTps: fixture.autoTps })
    const average = allowedAverageCost(ranked)!
    const manual = ranked.filter((row) => row.rank !== null)
      .reduce((sum, row) => sum + row.cost!.typ, 0) / ranked.filter((row) => row.rank !== null).length
    expect(average).toBeCloseTo(manual, 12)
  })

  test('handles missing tps by falling back to the model auto tps', () => {
    const ranked = rankProviders(rows, [], DEFAULT_RANK_CONFIG, { autoTps: 191 })
    const withoutTps = ranked.filter((row) => (row.tps ?? null) === null && row.rank !== null)
    // A row without its own measurement still scores (not treated as zero).
    for (const row of withoutTps) expect(row.speedScore).not.toBeNull()
  })
})

describe('model ranking', () => {
  test('ranks models by allowed-provider average cost, skipping unpriced ones', () => {
    const entries = [
      { connectionId: 'a', model: 'cheap', averageCost: 0.01, rank: null as number | null, providerCount: 3 },
      { connectionId: 'b', model: 'unknown', averageCost: null, rank: null as number | null, providerCount: 0 },
      { connectionId: 'c', model: 'pricey', averageCost: 0.5, rank: null as number | null, providerCount: 2 },
    ]
    rankModels(entries)
    expect(entries.find((entry) => entry.connectionId === 'a')!.rank).toBe(1)
    expect(entries.find((entry) => entry.connectionId === 'c')!.rank).toBe(2)
    expect(entries.find((entry) => entry.connectionId === 'b')!.rank).toBeNull()
  })
})

describe('formatting', () => {
  test('per-million conversion and IDR conversion', () => {
    expect(perMillion(0.0001)).toBeCloseTo(0.1, 10)
    expect(perMillion(undefined)).toBeNull()
    expect(toIdr(1, 18_400)).toBe(18_400)
    expect(toIdr(null, 18_400)).toBeNull()
    expect(formatIdr(0.01, 18_400)).toContain('184')
  })
})

describe('config normalization', () => {
  test('defaults are the documented session shape and IDR rate', () => {
    const config = defaultConfig()
    expect(config.idrRate).toBe(18_400)
    expect(config.usage.inputTyp).toBe(41_532)
    expect(config.usage.inputMin).toBe(23_000)
    expect(config.usage.inputMax).toBe(64_000)
    expect(config.usage.outputTyp).toBe(1_700)
    expect(config.usage.outputMax).toBe(2_400)
    expect(config.usage.cacheHitRate).toBeCloseTo(0.55, 10)
    expect(config.rankConfig.tpsCompetenceWeight).toBeCloseTo(0.30, 10)
    expect(config.reasoningGuard).toBe(true)
  })

  test('the reasoning guard can be switched off and survives a normalizing round-trip', () => {
    const config = normalizeConfig({ reasoningGuard: false })
    expect(config.reasoningGuard).toBe(false)
    expect(normalizeConfig(config).reasoningGuard).toBe(false)
  })

  test('garbage input falls back to defaults instead of throwing', () => {
    for (const input of [null, undefined, 42, 'nope', [], { usage: 'x' }]) {
      const config = normalizeConfig(input)
      expect(config.idrRate).toBe(18_400)
      expect(config.usage.inputTyp).toBe(41_532)
    }
  })

  test('clamps out-of-range numbers', () => {
    const config = normalizeConfig({ idrRate: -5, usage: { cacheHitRate: 9 }, rankConfig: { tpsCompetenceWeight: 4 } })
    expect(config.idrRate).toBeGreaterThan(0)
    expect(config.usage.cacheHitRate).toBe(1)
    expect(config.rankConfig.tpsCompetenceWeight).toBe(1)
  })

  test('keeps per-connection samplers and drops expired ignore entries', () => {
    const future = Date.now() + 60_000
    const past = Date.now() - 60_000
    const config = normalizeConfig({
      connections: {
        conn1: { samplers: { enabled: true, temperature: 0.7 }, ignoredPromos: { runware: future, stale: past } },
      },
    })
    expect(config.connections.conn1.samplers.enabled).toBe(true)
    expect(config.connections.conn1.samplers.temperature).toBe(0.7)
    expect(config.connections.conn1.ignoredPromos.runware).toBe(future)
    expect(config.connections.conn1.ignoredPromos.stale).toBeUndefined()
  })
})

describe('sampler parameters', () => {
  test('disabled samplers produce no overrides at all', () => {
    expect(samplerParameters({ ...normalizeSamplers({ enabled: false, temperature: 0.5 }) })).toEqual({})
  })

  test('only explicit values reach the request', () => {
    const samplers = normalizeSamplers({ enabled: true, temperature: 0.8, topP: null, maxTokens: 4096 })
    expect(samplerParameters(samplers)).toEqual({ temperature: 0.8, max_tokens: 4096 })
  })

  test('streaming off becomes the internal transport flag', () => {
    const samplers = normalizeSamplers({ enabled: true, streaming: false })
    expect(samplerParameters(samplers)).toEqual({ _streaming: false })
  })

  test('SubQ is excluded from sampler overrides by default', () => {
    const config = defaultConfig()
    expect(config.samplerExcludedProviders).toEqual([...DEFAULT_SAMPLER_EXCLUDED_PROVIDERS])
    expect(isSamplerExcluded(config, 'subq')).toBe(true)
    expect(isSamplerExcluded(config, 'SubQ')).toBe(true)
    expect(isSamplerExcluded(config, 'nanogpt')).toBe(false)
    expect(isSamplerExcluded(config, null)).toBe(false)
  })

  test('the excluded list is user-editable and normalized', () => {
    const config = normalizeConfig({ samplerExcludedProviders: [' SubQ ', 'subq', '', 42, 'custom'] })
    expect(config.samplerExcludedProviders).toEqual(['SubQ', 'custom'])
  })

  test('per-connection lookup is isolated by connection id', () => {
    const config = normalizeConfig({
      connections: { a: { samplers: { enabled: true, temperature: 0.2 } } },
    })
    expect(samplersFor(config, 'a').temperature).toBe(0.2)
    expect(samplersFor(config, 'b').enabled).toBe(false)
    expect(samplersFor(config, null).enabled).toBe(false)
  })
})
