/**
 * Pricing + competence ranking for Ecco.
 *
 * Pure functions only — no DOM, no spindle, no fetch — so the math can be
 * tested independently of the UI. NanoGPT reports per-1k-token USD prices;
 * everything user-facing here is per-1M tokens plus an IDR conversion.
 */

export interface NanoGptPricing {
  inputPer1kTokens?: number
  outputPer1kTokens?: number
  cacheReadInputPer1kTokens?: number
}

export interface ProviderRow {
  provider: string
  displayName?: string
  available?: boolean
  pricing?: NanoGptPricing
  effectivePricing?: {
    effective_price?: NanoGptPricing
    list_price?: NanoGptPricing
  }
  quantization?: string
  tps?: number | null
  ttftMs?: number | null
  promoDiscountPct?: number | null
  supportsPromptCaching?: boolean
  maxInputTokens?: number
  maxOutputTokens?: number
  region?: { code?: string; label?: string }
  uptime?: { uptimePct?: number }
  supportedReasoningEfforts?: string[]
}

export interface UsageProfile {
  inputMin: number
  inputTyp: number
  inputMax: number
  outputTyp: number
  outputMax: number
  cacheHitRate: number
}

/** The user's measured session shape (SillyTavern prompts, short replies). */
export const DEFAULT_USAGE: UsageProfile = {
  inputMin: 23_000,
  inputTyp: 41_532,
  inputMax: 64_000,
  outputTyp: 1_700,
  outputMax: 2_400,
  cacheHitRate: 0.55,
}

export const DEFAULT_IDR_RATE = 18_400

export interface RankConfig {
  usage: UsageProfile
  idrRate: number
  tpsCompetenceWeight: number
  precisionMultipliers: Record<string, number>
}

export const DEFAULT_RANK_CONFIG: RankConfig = {
  usage: { ...DEFAULT_USAGE },
  idrRate: DEFAULT_IDR_RATE,
  tpsCompetenceWeight: 0.30,
  precisionMultipliers: {
    FP16: 1.0,
    BF16: 1.0,
    FP8: 0.95,
    UNK: 0.90,
    FP4: 0.75,
  },
}

/** Normalize NanoGPT's quantization strings onto the multiplier buckets. */
export function precisionClass(quantization?: string | null): keyof typeof DEFAULT_RANK_CONFIG.precisionMultipliers {
  const q = String(quantization ?? '').toLowerCase().trim()
  if (!q || q === 'unknown' || q === 'unk') return 'UNK'
  if (q === 'fp4' || q === 'mxfp4' || q === 'nvfp4' || q === 'fp4_e2m1') return 'FP4'
  if (q === 'fp8' || q === 'fp8_e4m3' || q === 'fp8_e5m2') return 'FP8'
  if (q === 'fp16' || q === 'float16') return 'FP16'
  if (q === 'bf16' || q === 'bfloat16') return 'BF16'
  return 'UNK'
}

/**
 * A finer, bit-width-ordered classification used only for row tinting.
 *
 * `precisionClass` collapses onto the multiplier buckets the rank config
 * knows about (and sends int8/fp6 to UNK). The table's colour scale wants the
 * actual ladder — fp32 > 16-bit > 8-bit > 6-bit > 4-bit > unknown — so the
 * two stay separate: colour never changes the score.
 */
export type QuantizationTier = 'Q32' | 'Q16' | 'Q8' | 'Q6' | 'Q4' | 'QUNK'

export function quantizationTier(quantization?: string | null): QuantizationTier {
  const q = String(quantization ?? '').toLowerCase().trim()
  if (!q || q === 'unknown' || q === 'unk') return 'QUNK'
  if (q === 'fp32' || q === 'float32') return 'Q32'
  if (q === 'fp16' || q === 'float16' || q === 'bf16' || q === 'bfloat16') return 'Q16'
  if (q === 'fp8' || q === 'fp8_e4m3' || q === 'fp8_e5m2' || q === 'int8') return 'Q8'
  if (q === 'fp6' || q === 'int6') return 'Q6'
  if (q === 'fp4' || q === 'mxfp4' || q === 'nvfp4' || q === 'fp4_e2m1' || q === 'int4') return 'Q4'
  return 'QUNK'
}

export function precisionMultiplier(quantization: string | null | undefined, config: RankConfig = DEFAULT_RANK_CONFIG): number {
  const bucket = precisionClass(quantization)
  return config.precisionMultipliers[bucket] ?? config.precisionMultipliers.UNK ?? 0.9
}

/** The price actually charged: the effective price wins over the sticker price. */
export function effectivePrice(row: ProviderRow): NanoGptPricing | undefined {
  return row.effectivePricing?.effective_price ?? row.pricing ?? row.effectivePricing?.list_price
}

/**
 * Cost of one session in USD.
 *
 * Cached input is billed at the cache-read rate when the provider advertises
 * one; otherwise the cached share is billed as normal input so a provider that
 * does not support caching is never ranked as cheaper than it is.
 */
export function sessionCostUsd(
  price: NanoGptPricing | undefined,
  inputTokens: number,
  outputTokens: number,
  cacheHitRate: number,
): number | null {
  if (!price) return null
  const input = price.inputPer1kTokens
  const output = price.outputPer1kTokens
  if (typeof input !== 'number' || typeof output !== 'number') return null
  const cache = typeof price.cacheReadInputPer1kTokens === 'number' ? price.cacheReadInputPer1kTokens : input
  const hit = Math.min(1, Math.max(0, cacheHitRate))
  // Price is per 1k tokens, so every token count is divided by 1000 once. The
  // cached share is billed at the cache rate, not scaled by its ratio — a
  // cache rate of 0.0001 next to an input rate of 0.001 must cost 1/10th.
  const inputUsd = (inputTokens * (1 - hit) * input + inputTokens * hit * cache) / 1000
  const outputUsd = (outputTokens * output) / 1000
  return inputUsd + outputUsd
}

export interface CostBand {
  min: number
  typ: number
  max: number
}

export function sessionCostBand(row: ProviderRow, config: RankConfig = DEFAULT_RANK_CONFIG): CostBand | null {
  return costBandFromPrice(effectivePrice(row), config)
}

/**
 * The same session cost band, computed from a bare price.
 *
 * Needed for the "Auto" row: NanoGPT's automatic route is not a provider, so
 * it has no provider row to read a price from — it bills at the model's
 * `defaultPrice` instead. Running that price through this function keeps the
 * comparison against real providers honest (same usage shape, same cache
 * treatment) instead of eyeballing two different number formats.
 */
export function costBandFromPrice(
  price: NanoGptPricing | undefined,
  config: RankConfig = DEFAULT_RANK_CONFIG,
): CostBand | null {
  if (!price) return null
  const { usage } = config
  const min = sessionCostUsd(price, usage.inputMin, usage.outputTyp, usage.cacheHitRate)
  const typ = sessionCostUsd(price, usage.inputTyp, usage.outputTyp, usage.cacheHitRate)
  const max = sessionCostUsd(price, usage.inputMax, usage.outputMax, usage.cacheHitRate)
  if (min === null || typ === null || max === null) return null
  return { min, typ, max }
}

/** USD per 1M tokens, for display next to the raw per-1k value NanoGPT returns. */
export function perMillion(per1k?: number | null): number | null {
  return typeof per1k === 'number' && Number.isFinite(per1k) ? per1k * 1000 : null
}

export function toIdr(usd: number | null | undefined, idrRate: number): number | null {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return null
  return usd * idrRate
}

export interface RankedProvider extends ProviderRow {
  /** Rank within the allowed set, 1 = best. Null when the row cannot be scored. */
  rank: number | null
  cost: CostBand | null
  /** 0..1, 1 = cheapest in the allowed set. */
  priceScore: number | null
  /** 0..1, 1 = fastest in the allowed set. */
  speedScore: number | null
  /** priceScore/speedScore blend before the precision penalty. */
  competence: number | null
  /** Competence after the precision multiplier; this is what rank orders. */
  score: number | null
  precision: ReturnType<typeof precisionClass>
  precisionMult: number
  /** True when this row is outside the allowed list but cheaper than its average. */
  cheaperThanAllowed: boolean
  /** True when the row advertises a promotional discount. */
  promo: boolean
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function normalize(value: number | null, lo: number | null, hi: number | null, invert: boolean): number | null {
  if (value === null || lo === null || hi === null) return null
  if (!Number.isFinite(value)) return null
  if (hi - lo < 1e-12) return 1
  const t = (value - lo) / (hi - lo)
  return invert ? 1 - t : t
}

/**
 * Rank providers by cost/competence.
 *
 * `allowed` is the user's allow-list for the model. When it is non-empty the
 * score distribution is computed from allowed rows only — outsiders get a
 * score too, so the UI can flag a cheaper provider that the user is missing,
 * but `rank` is only assigned inside the allowed set.
 */
export function rankProviders(
  rows: ProviderRow[],
  allowed: string[],
  config: RankConfig = DEFAULT_RANK_CONFIG,
  options: { autoTps?: number | null } = {},
): RankedProvider[] {
  const allowedSet = new Set(allowed.map((entry) => entry.trim()).filter(Boolean))
  const priced = rows.map((row) => ({ row, cost: sessionCostBand(row, config) }))
  const scored = priced.filter((entry) => entry.cost !== null)

  // Speed baseline: providers that report tps, falling back to the model's
  // auto-routing tps so a row without its own measurement is not scored as
  // infinitely slow. Everything unknown shares the median of what we do know.
  const knownTps = scored
    .map((entry) => entry.row.tps)
    .filter((tps): tps is number => typeof tps === 'number' && tps > 0)
  const fallbackTps = typeof options.autoTps === 'number' && options.autoTps > 0
    ? options.autoTps
    : median(knownTps)
  const tpsOf = (row: ProviderRow): number | null => {
    if (typeof row.tps === 'number' && row.tps > 0) return row.tps
    return fallbackTps
  }

  const inScope = scored.filter((entry) => allowedSet.size === 0
    ? entry.row.available !== false
    : allowedSet.has(entry.row.provider))
  // An allow-list can name providers that are missing from the response
  // entirely (renamed upstream, temporarily delisted). Scoring against nothing
  // would blank the whole table, so fall back to treating the list as absent.
  const effectiveAllowed = inScope.length ? allowedSet : new Set<string>()
  const basis = inScope.length
    ? inScope
    : scored.filter((entry) => entry.row.available !== false)

  const typCosts = basis.map((entry) => entry.cost!.typ)
  const costLo = typCosts.length ? Math.min(...typCosts) : null
  const costHi = typCosts.length ? Math.max(...typCosts) : null
  const tpsList = basis.map((entry) => tpsOf(entry.row)).filter((tps): tps is number => tps !== null)
  const tpsLo = tpsList.length ? Math.min(...tpsList) : null
  const tpsHi = tpsList.length ? Math.max(...tpsList) : null
  const allowedAvg = basis.length
    ? basis.reduce((sum, entry) => sum + entry.cost!.typ, 0) / basis.length
    : null

  const weight = Math.min(1, Math.max(0, config.tpsCompetenceWeight))

  const ranked: RankedProvider[] = priced.map(({ row, cost }) => {
    const priceScore = cost ? normalize(cost.typ, costLo, costHi, true) : null
    const speedScore = normalize(tpsOf(row), tpsLo, tpsHi, false)
    const competence = priceScore === null
      ? null
      : speedScore === null
        ? priceScore
        : (1 - weight) * priceScore + weight * speedScore
    const mult = precisionMultiplier(row.quantization, config)
    // Score is cost/competence only. Availability is a separate gate: the rank
    // loop below excludes unavailable rows outright instead of penalizing them,
    // so a provider coming back online does not silently change everyone else's
    // score.
    const score = competence === null ? null : competence * mult
    const inAllowed = effectiveAllowed.size === 0 ? true : effectiveAllowed.has(row.provider)
    const promoPct = typeof row.promoDiscountPct === 'number' ? row.promoDiscountPct : 0
    return {
      ...row,
      rank: null,
      cost,
      priceScore,
      speedScore,
      competence,
      score,
      precision: precisionClass(row.quantization),
      precisionMult: mult,
      cheaperThanAllowed: !inAllowed
        && cost !== null
        && allowedAvg !== null
        && cost.typ < allowedAvg
        && row.available !== false,
      promo: promoPct > 0,
    }
  })

  const rankable = ranked
    .filter((row) => row.score !== null && row.available !== false
      && (effectiveAllowed.size === 0 || effectiveAllowed.has(row.provider)))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
  for (const [index, row] of rankable.entries()) row.rank = index + 1

  return ranked
}

/** Average typical-session cost across the allowed (or available) providers. */
export function allowedAverageCost(ranked: RankedProvider[]): number | null {
  const basis = ranked.filter((row) => row.rank !== null && row.cost !== null)
  if (!basis.length) return null
  return basis.reduce((sum, row) => sum + row.cost!.typ, 0) / basis.length
}

export interface ModelPriceRank {
  connectionId: string
  model: string
  /** Average typical-session cost in USD over the allowed providers. */
  averageCost: number | null
  /** Position among the compared models, 1 = cheapest. */
  rank: number | null
  providerCount: number
}

/** Rank models against each other by their allowed-provider average cost. */
export function rankModels(entries: ModelPriceRank[]): ModelPriceRank[] {
  const costed = entries.filter((entry) => entry.averageCost !== null)
    .sort((a, b) => (a.averageCost ?? 0) - (b.averageCost ?? 0))
  for (const entry of entries) entry.rank = null
  for (const [index, entry] of costed.entries()) entry.rank = index + 1
  return entries
}

/** Formats a USD amount with enough precision for sub-cent token prices. */
export function formatUsd(value: number | null | undefined, digits = 4): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  const decimals = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6
  return `$${value.toFixed(digits ?? decimals).replace(/\.?0+$/, '')}`
}

export function formatIdr(value: number | null | undefined, idrRate: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const idr = value * idrRate
  const rounded = Math.round(idr)
  return `Rp ${rounded.toLocaleString('id-ID')}`
}

export function formatTokens(value: number): string {
  return value.toLocaleString('en-US')
}
