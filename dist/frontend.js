// src/pricing.ts
var DEFAULT_USAGE = {
  inputMin: 23000,
  inputTyp: 41532,
  inputMax: 64000,
  outputTyp: 1700,
  outputMax: 2400,
  cacheHitRate: 0.55
};
var DEFAULT_IDR_RATE = 18400;
var DEFAULT_RANK_CONFIG = {
  usage: { ...DEFAULT_USAGE },
  idrRate: DEFAULT_IDR_RATE,
  tpsCompetenceWeight: 0.3,
  precisionMultipliers: {
    FP16: 1,
    BF16: 1,
    FP8: 0.95,
    UNK: 0.9,
    FP4: 0.75
  }
};
function precisionClass(quantization) {
  const q = String(quantization ?? "").toLowerCase().trim();
  if (!q || q === "unknown" || q === "unk")
    return "UNK";
  if (q === "fp4" || q === "mxfp4" || q === "nvfp4" || q === "fp4_e2m1")
    return "FP4";
  if (q === "fp8" || q === "fp8_e4m3" || q === "fp8_e5m2")
    return "FP8";
  if (q === "fp16" || q === "float16")
    return "FP16";
  if (q === "bf16" || q === "bfloat16")
    return "BF16";
  return "UNK";
}
function quantizationTier(quantization) {
  const q = String(quantization ?? "").toLowerCase().trim();
  if (!q || q === "unknown" || q === "unk")
    return "QUNK";
  if (q === "fp32" || q === "float32")
    return "Q32";
  if (q === "fp16" || q === "float16" || q === "bf16" || q === "bfloat16")
    return "Q16";
  if (q === "fp8" || q === "fp8_e4m3" || q === "fp8_e5m2" || q === "int8")
    return "Q8";
  if (q === "fp6" || q === "int6")
    return "Q6";
  if (q === "fp4" || q === "mxfp4" || q === "nvfp4" || q === "fp4_e2m1" || q === "int4")
    return "Q4";
  return "QUNK";
}
function precisionMultiplier(quantization, config = DEFAULT_RANK_CONFIG) {
  const bucket = precisionClass(quantization);
  return config.precisionMultipliers[bucket] ?? config.precisionMultipliers.UNK ?? 0.9;
}
function effectivePrice(row) {
  return row.effectivePricing?.effective_price ?? row.pricing ?? row.effectivePricing?.list_price;
}
function sessionCostUsd(price, inputTokens, outputTokens, cacheHitRate) {
  if (!price)
    return null;
  const input = price.inputPer1kTokens;
  const output = price.outputPer1kTokens;
  if (typeof input !== "number" || typeof output !== "number")
    return null;
  const cache = typeof price.cacheReadInputPer1kTokens === "number" ? price.cacheReadInputPer1kTokens : input;
  const hit = Math.min(1, Math.max(0, cacheHitRate));
  const inputUsd = (inputTokens * (1 - hit) * input + inputTokens * hit * cache) / 1000;
  const outputUsd = outputTokens * output / 1000;
  return inputUsd + outputUsd;
}
function sessionCostBand(row, config = DEFAULT_RANK_CONFIG) {
  return costBandFromPrice(effectivePrice(row), config);
}
function costBandFromPrice(price, config = DEFAULT_RANK_CONFIG) {
  if (!price)
    return null;
  const { usage } = config;
  const min = sessionCostUsd(price, usage.inputMin, usage.outputTyp, usage.cacheHitRate);
  const typ = sessionCostUsd(price, usage.inputTyp, usage.outputTyp, usage.cacheHitRate);
  const max = sessionCostUsd(price, usage.inputMax, usage.outputMax, usage.cacheHitRate);
  if (min === null || typ === null || max === null)
    return null;
  return { min, typ, max };
}
function perMillion(per1k) {
  return typeof per1k === "number" && Number.isFinite(per1k) ? per1k * 1000 : null;
}
function median(values) {
  if (!values.length)
    return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
function normalize(value, lo, hi, invert) {
  if (value === null || lo === null || hi === null)
    return null;
  if (!Number.isFinite(value))
    return null;
  if (hi - lo < 1e-12)
    return 1;
  const t = (value - lo) / (hi - lo);
  return invert ? 1 - t : t;
}
function rankProviders(rows, allowed, config = DEFAULT_RANK_CONFIG, options = {}) {
  const allowedSet = new Set(allowed.map((entry) => entry.trim()).filter(Boolean));
  const priced = rows.map((row) => ({ row, cost: sessionCostBand(row, config) }));
  const scored = priced.filter((entry) => entry.cost !== null);
  const knownTps = scored.map((entry) => entry.row.tps).filter((tps) => typeof tps === "number" && tps > 0);
  const fallbackTps = typeof options.autoTps === "number" && options.autoTps > 0 ? options.autoTps : median(knownTps);
  const tpsOf = (row) => {
    if (typeof row.tps === "number" && row.tps > 0)
      return row.tps;
    return fallbackTps;
  };
  const inScope = scored.filter((entry) => allowedSet.size === 0 ? entry.row.available !== false : allowedSet.has(entry.row.provider));
  const effectiveAllowed = inScope.length ? allowedSet : new Set;
  const basis = inScope.length ? inScope : scored.filter((entry) => entry.row.available !== false);
  const typCosts = basis.map((entry) => entry.cost.typ);
  const costLo = typCosts.length ? Math.min(...typCosts) : null;
  const costHi = typCosts.length ? Math.max(...typCosts) : null;
  const tpsList = basis.map((entry) => tpsOf(entry.row)).filter((tps) => tps !== null);
  const tpsLo = tpsList.length ? Math.min(...tpsList) : null;
  const tpsHi = tpsList.length ? Math.max(...tpsList) : null;
  const allowedAvg = basis.length ? basis.reduce((sum, entry) => sum + entry.cost.typ, 0) / basis.length : null;
  const weight = Math.min(1, Math.max(0, config.tpsCompetenceWeight));
  const ranked = priced.map(({ row, cost }) => {
    const priceScore = cost ? normalize(cost.typ, costLo, costHi, true) : null;
    const speedScore = normalize(tpsOf(row), tpsLo, tpsHi, false);
    const competence = priceScore === null ? null : speedScore === null ? priceScore : (1 - weight) * priceScore + weight * speedScore;
    const mult = precisionMultiplier(row.quantization, config);
    const score = competence === null ? null : competence * mult;
    const inAllowed = effectiveAllowed.size === 0 ? true : effectiveAllowed.has(row.provider);
    const promoPct = typeof row.promoDiscountPct === "number" ? row.promoDiscountPct : 0;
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
      cheaperThanAllowed: !inAllowed && cost !== null && allowedAvg !== null && cost.typ < allowedAvg && row.available !== false,
      promo: promoPct > 0
    };
  });
  const rankable = ranked.filter((row) => row.score !== null && row.available !== false && (effectiveAllowed.size === 0 || effectiveAllowed.has(row.provider))).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  for (const [index, row] of rankable.entries())
    row.rank = index + 1;
  return ranked;
}
function allowedAverageCost(ranked) {
  const basis = ranked.filter((row) => row.rank !== null && row.cost !== null);
  if (!basis.length)
    return null;
  return basis.reduce((sum, row) => sum + row.cost.typ, 0) / basis.length;
}
function rankModels(entries) {
  const costed = entries.filter((entry) => entry.averageCost !== null).sort((a, b) => (a.averageCost ?? 0) - (b.averageCost ?? 0));
  for (const entry of entries)
    entry.rank = null;
  for (const [index, entry] of costed.entries())
    entry.rank = index + 1;
  return entries;
}
function formatUsd(value, digits = 4) {
  if (typeof value !== "number" || !Number.isFinite(value))
    return "—";
  const abs = Math.abs(value);
  const decimals = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
  return `$${value.toFixed(digits ?? decimals).replace(/\.?0+$/, "")}`;
}
function formatIdr(value, idrRate) {
  if (typeof value !== "number" || !Number.isFinite(value))
    return "—";
  const idr = value * idrRate;
  const rounded = Math.round(idr);
  return `Rp ${rounded.toLocaleString("id-ID")}`;
}

// src/ecco-prompts.ts
var DEFAULT_SELECTION = { enabled: false, active: [] };
var MAX_PROMPT_ITEMS = 40;
var MAX_PROMPT_TEXT = 20000;
var MAX_LABEL = 80;
var MAX_DEPTH = 200;
var MAX_ID = 64;
var POSITIONS = ["head", "tail", "depth"];
var ROLES = ["system", "user", "assistant"];
var POSITION_LABELS = {
  head: "Head (before everything)",
  tail: "Tail (after everything)",
  depth: "At depth (between turns)"
};
function normalizePromptDelta(raw, index = 0) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const input = raw;
  const position = POSITIONS.includes(input.position) ? input.position : "tail";
  const role = ROLES.includes(input.role) ? input.role : "system";
  const depthRaw = typeof input.depth === "number" ? input.depth : Number(input.depth);
  const depth = Number.isFinite(depthRaw) ? Math.min(MAX_DEPTH, Math.max(0, Math.floor(depthRaw))) : 0;
  const id = typeof input.id === "string" && input.id.trim() ? input.id.trim().slice(0, MAX_ID) : `prompt-${index}`;
  return {
    id,
    label: typeof input.label === "string" ? input.label.trim().slice(0, MAX_LABEL) : "",
    text: typeof input.text === "string" ? input.text.slice(0, MAX_PROMPT_TEXT) : "",
    position,
    role,
    depth,
    enabled: input.enabled !== false
  };
}
function normalizeLibrary(raw) {
  const itemsRaw = Array.isArray(raw) ? raw : [];
  const items = [];
  const seen = new Set;
  for (let index = 0;index < itemsRaw.length && items.length < MAX_PROMPT_ITEMS; index += 1) {
    const item = normalizePromptDelta(itemsRaw[index], index);
    if (!item)
      continue;
    if (seen.has(item.id))
      item.id = `${item.id}-${index}`;
    seen.add(item.id);
    items.push(item);
  }
  return items;
}
function normalizeSelection(raw) {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const activeRaw = Array.isArray(input.active) ? input.active : [];
  const active = [];
  const seen = new Set;
  for (const value of activeRaw) {
    if (typeof value !== "string")
      continue;
    const id = value.trim().slice(0, MAX_ID);
    if (!id || seen.has(id))
      continue;
    seen.add(id);
    active.push(id);
  }
  return { enabled: input.enabled === true, active };
}

// src/ecco-config.ts
var DEFAULT_SAMPLERS = {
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
  streaming: true
};
var DEFAULT_UI = {
  showProviderTable: true,
  showUnavailable: false,
  showRank: true,
  showSamplers: false,
  showPrompts: false,
  showTuning: false,
  sortBy: "rank",
  sortDir: "asc",
  sectionOpen: {}
};
var DEFAULT_SAMPLER_EXCLUDED_PROVIDERS = ["subq"];
function defaultConfig() {
  return {
    version: 1,
    idrRate: DEFAULT_IDR_RATE,
    usage: { ...DEFAULT_USAGE },
    rankConfig: {
      ...DEFAULT_RANK_CONFIG,
      usage: { ...DEFAULT_USAGE },
      precisionMultipliers: { ...DEFAULT_RANK_CONFIG.precisionMultipliers }
    },
    ui: { ...DEFAULT_UI },
    prompts: [],
    connections: {},
    samplerExcludedProviders: [...DEFAULT_SAMPLER_EXCLUDED_PROVIDERS],
    reasoningGuard: true,
    hideLumibooksInPickers: true,
    collapseRecentConnections: true
  };
}
function num(value, fallback, min, max) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed))
    return fallback;
  return Math.min(max, Math.max(min, parsed));
}
function optionalNum(value, min, max) {
  if (value === null || value === undefined || value === "")
    return null;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed))
    return null;
  return Math.min(max, Math.max(min, parsed));
}
function bool(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}
function normalizeSectionOpen(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "boolean")
      continue;
    if (!key || key.length > 120)
      continue;
    out[key] = value;
  }
  return out;
}
function normalizeSamplers(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const base = DEFAULT_SAMPLERS;
  return {
    enabled: bool(input.enabled, base.enabled),
    maxTokens: optionalNum(input.maxTokens, 1, 1e6),
    contextSize: optionalNum(input.contextSize, 1024, 4194304),
    temperature: optionalNum(input.temperature, 0, 2),
    topP: optionalNum(input.topP, 0, 1),
    minP: optionalNum(input.minP, 0, 1),
    topK: optionalNum(input.topK, 0, 1000),
    frequencyPenalty: optionalNum(input.frequencyPenalty, 0, 2),
    presencePenalty: optionalNum(input.presencePenalty, 0, 2),
    repetitionPenalty: optionalNum(input.repetitionPenalty, 0, 2),
    streaming: bool(input.streaming, true)
  };
}
function dedupeProviders(values) {
  const seen = new Set;
  const result = [];
  for (const value of values) {
    if (typeof value !== "string")
      continue;
    const trimmed = value.trim();
    if (!trimmed)
      continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key))
      continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}
function migrateConnectionPrompts(raw, library) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ...DEFAULT_SELECTION };
  const input = raw;
  if (Array.isArray(input.active) || input.items === undefined) {
    return normalizeSelection(input);
  }
  const legacy = Array.isArray(input.items) ? input.items : [];
  const active = [];
  for (let index = 0;index < legacy.length; index += 1) {
    const item = normalizePromptDelta(legacy[index], index);
    if (!item)
      continue;
    const existing = library.find((entry) => entry.id === item.id);
    if (!existing) {
      library.push(item);
      active.push(item.id);
      continue;
    }
    if (existing.text !== item.text) {
      const fork = { ...item, id: `${item.id}-${active.length}` };
      library.push(fork);
      active.push(fork.id);
    } else {
      active.push(item.id);
    }
  }
  return { enabled: input.enabled === true, active };
}
function normalizeConfig(raw) {
  const base = defaultConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return base;
  const input = raw;
  const usageIn = input.usage && typeof input.usage === "object" ? input.usage : {};
  const usage = {
    inputMin: num(usageIn.inputMin, base.usage.inputMin, 0, 1e7),
    inputTyp: num(usageIn.inputTyp, base.usage.inputTyp, 0, 1e7),
    inputMax: num(usageIn.inputMax, base.usage.inputMax, 0, 1e7),
    outputTyp: num(usageIn.outputTyp, base.usage.outputTyp, 0, 1e6),
    outputMax: num(usageIn.outputMax, base.usage.outputMax, 0, 1e6),
    cacheHitRate: num(usageIn.cacheHitRate, base.usage.cacheHitRate, 0, 1)
  };
  const rankIn = input.rankConfig && typeof input.rankConfig === "object" ? input.rankConfig : {};
  const multIn = rankIn.precisionMultipliers && typeof rankIn.precisionMultipliers === "object" ? rankIn.precisionMultipliers : {};
  const precisionMultipliers = { ...base.rankConfig.precisionMultipliers };
  for (const key of Object.keys(precisionMultipliers)) {
    const parsed = Number(multIn[key]);
    if (Number.isFinite(parsed))
      precisionMultipliers[key] = Math.min(2, Math.max(0, parsed));
  }
  const uiIn = input.ui && typeof input.ui === "object" ? input.ui : {};
  const sortValues = new Set(["rank", "in", "out", "session", "speed", "name"]);
  const connections = {};
  const library = normalizeLibrary(input.prompts);
  const connIn = input.connections && typeof input.connections === "object" ? input.connections : {};
  for (const [id, value] of Object.entries(connIn)) {
    if (!id || !value || typeof value !== "object")
      continue;
    const ignoredRaw = value.ignoredPromos && typeof value.ignoredPromos === "object" ? value.ignoredPromos : {};
    const ignoredPromos = {};
    for (const [provider, until] of Object.entries(ignoredRaw)) {
      const parsed = Number(until);
      if (provider && Number.isFinite(parsed) && parsed > Date.now())
        ignoredPromos[provider] = parsed;
    }
    connections[id] = {
      samplers: normalizeSamplers(value.samplers),
      prompts: migrateConnectionPrompts(value.prompts, library),
      ignoredPromos
    };
  }
  return {
    version: 1,
    idrRate: num(input.idrRate, base.idrRate, 1, 1e6),
    usage,
    rankConfig: {
      usage,
      idrRate: num(input.idrRate, base.idrRate, 1, 1e6),
      tpsCompetenceWeight: num(rankIn.tpsCompetenceWeight, base.rankConfig.tpsCompetenceWeight, 0, 1),
      precisionMultipliers
    },
    ui: {
      showProviderTable: bool(uiIn.showProviderTable, base.ui.showProviderTable),
      showUnavailable: bool(uiIn.showUnavailable, base.ui.showUnavailable),
      showRank: bool(uiIn.showRank, base.ui.showRank),
      showSamplers: bool(uiIn.showSamplers, base.ui.showSamplers),
      showPrompts: bool(uiIn.showPrompts, base.ui.showPrompts),
      showTuning: bool(uiIn.showTuning, base.ui.showTuning),
      sortBy: sortValues.has(String(uiIn.sortBy)) ? uiIn.sortBy : base.ui.sortBy,
      sortDir: uiIn.sortDir === "desc" ? "desc" : "asc",
      sectionOpen: normalizeSectionOpen(uiIn.sectionOpen)
    },
    prompts: library,
    connections,
    reasoningGuard: bool(input.reasoningGuard, base.reasoningGuard),
    hideLumibooksInPickers: bool(input.hideLumibooksInPickers, base.hideLumibooksInPickers),
    collapseRecentConnections: bool(input.collapseRecentConnections, base.collapseRecentConnections),
    samplerExcludedProviders: Array.isArray(input.samplerExcludedProviders) ? dedupeProviders(input.samplerExcludedProviders) : [...DEFAULT_SAMPLER_EXCLUDED_PROVIDERS]
  };
}
function samplersFor(config, connectionId) {
  if (!connectionId)
    return DEFAULT_SAMPLERS;
  return config.connections[connectionId]?.samplers ?? DEFAULT_SAMPLERS;
}

// src/ecco-ui.ts
function h(tag, props = null, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false)
        continue;
      if (key === "class")
        el.className = String(value);
      else if (key === "text")
        el.textContent = String(value);
      else if (key === "html")
        el.innerHTML = String(value);
      else if (key.startsWith("on") && typeof value === "function") {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === "value" && el.value !== undefined) {
        el.value = value;
      } else if (key === "checked" && el.checked !== undefined) {
        el.checked = Boolean(value);
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  append(el, children);
  return el;
}
function append(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false)
      continue;
    parent.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
}
function clear(el) {
  while (el.firstChild)
    el.removeChild(el.firstChild);
}
function button(label, onClick, opts = {}) {
  const cls = ["ecco-btn"];
  if (opts.variant === "primary")
    cls.push("ecco-btn-primary");
  if (opts.variant === "small")
    cls.push("ecco-btn-sm");
  if (opts.variant === "ghost")
    cls.push("ecco-btn-ghost");
  if (opts.active)
    cls.push("ecco-on");
  return h("button", {
    class: cls.join(" "),
    type: "button",
    title: opts.title,
    "aria-label": opts.ariaLabel,
    disabled: opts.disabled,
    text: label,
    style: opts.width ? `width:${opts.width}px;min-width:${opts.width}px;justify-content:center;padding-left:0;padding-right:0` : undefined,
    onClick
  });
}
function chip(label, opts = {}) {
  const el = h("span", { class: `ecco-chip ${opts.tone ? `ecco-chip-${opts.tone}` : ""}`, title: opts.title }, h("span", { text: label }));
  if (opts.onRemove) {
    el.append(h("button", {
      class: "ecco-chip-x",
      type: "button",
      title: `Remove ${label}`,
      text: "×",
      onClick: (event) => {
        event.stopPropagation();
        opts.onRemove();
      }
    }));
  }
  return el;
}
function badge(text, tone = "muted") {
  return h("span", { class: `ecco-badge ecco-badge-${tone}`, text });
}
function toggleRow(label, checked, onChange, hint) {
  const input = h("input", { type: "checkbox", checked });
  input.addEventListener("change", () => onChange(input.checked));
  return h("label", { class: "ecco-toggle" }, input, h("span", { class: "ecco-toggle-body" }, h("span", { class: "ecco-toggle-label", text: label }), hint ? h("span", { class: "ecco-hint", text: hint }) : null));
}
function numberField(label, value, onChange, opts = {}) {
  const input = h("input", {
    class: "ecco-input ecco-num",
    type: "number",
    value: value === null || value === undefined ? "" : String(value),
    min: opts.min,
    max: opts.max,
    step: opts.step,
    placeholder: opts.placeholder,
    style: opts.width ? `width:${opts.width}` : undefined
  });
  const commit = () => {
    const raw = input.value.trim();
    if (raw === "") {
      onChange(null);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed))
      return;
    const clamped = Math.min(opts.max ?? Number.POSITIVE_INFINITY, Math.max(opts.min ?? Number.NEGATIVE_INFINITY, parsed));
    input.value = String(clamped);
    onChange(clamped);
  };
  input.addEventListener("change", commit);
  return h("label", { class: "ecco-field" }, h("span", { class: "ecco-field-label", text: label }), h("span", { class: "ecco-field-control" }, input, opts.suffix ? h("span", { class: "ecco-suffix", text: opts.suffix }) : null));
}
function textArea(value, onChange, opts = {}) {
  const el = h("textarea", {
    class: "ecco-input ecco-textarea",
    rows: opts.rows ?? 4,
    placeholder: opts.placeholder,
    "aria-label": opts.ariaLabel,
    value
  });
  let last = value;
  el.addEventListener("blur", () => {
    if (el.value === last)
      return;
    last = el.value;
    onChange(el.value);
  });
  return el;
}
function selectField(label, value, options, onChange) {
  const select = h("select", { class: "ecco-input ecco-select" });
  for (const option of options) {
    const el = h("option", { value: option.value, text: option.label });
    if (option.value === value)
      el.selected = true;
    select.append(el);
  }
  select.addEventListener("change", () => onChange(select.value));
  return h("label", { class: "ecco-field" }, h("span", { class: "ecco-field-label", text: label }), select);
}
function section(title, children, opts = {}) {
  const body = h("div", { class: "ecco-section-body" }, ...children);
  let isOpen = opts.open ?? true;
  body.style.display = isOpen ? "" : "none";
  const caret = h("span", { class: "ecco-section-caret", text: isOpen ? "▾" : "▸" });
  const head = h("div", {
    class: "ecco-section-head",
    role: "button",
    tabindex: "0",
    "aria-expanded": String(isOpen),
    "aria-label": title,
    onClick: () => {
      isOpen = !isOpen;
      body.style.display = isOpen ? "" : "none";
      caret.textContent = isOpen ? "▾" : "▸";
      head.setAttribute("aria-expanded", String(isOpen));
      opts.onToggle?.(isOpen);
    },
    onKeydown: (event) => {
      if (event.key !== "Enter" && event.key !== " ")
        return;
      if (event.target !== head)
        return;
      event.preventDefault();
      head.click();
    }
  }, caret, h("span", { class: "ecco-section-title", text: title }), opts.hint ? h("span", { class: "ecco-hint ecco-section-hint", text: opts.hint }) : null, opts.actions ? h("span", { class: "ecco-section-actions", onClick: (e) => e.stopPropagation() }, ...opts.actions) : null);
  return h("div", { class: "ecco-section" }, head, body);
}
var ECCO_STYLE = `
.ecco-root { display:flex; flex-direction:column; gap:10px; padding:12px; height:100%; overflow:auto; font-size:12.5px; color:var(--lumiverse-text, inherit); }
.ecco-sub { opacity:.62; font-size:11px; }
.ecco-hint { opacity:.6; font-size:10.5px; line-height:1.4; }
.ecco-toolbar { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
.ecco-search { flex:1 1 150px; min-width:110px; }
.ecco-input { background:rgba(127,127,127,.10); color:inherit; border:1px solid rgba(127,127,127,.26); border-radius:7px; padding:5px 8px; font:inherit; font-size:12px; min-width:0; }
.ecco-input:focus-visible { outline:2px solid var(--lumiverse-primary,#9370DB); outline-offset:1px; }
.ecco-num { width:76px; font-variant-numeric:tabular-nums; }
.ecco-select { cursor:pointer; }
/* Prompts are paragraphs; wrap and keep the monospace rhythm off so they read
   like prose, and allow vertical resize without breaking the drawer layout. */
.ecco-textarea { width:100%; box-sizing:border-box; font-family:inherit; line-height:1.5; resize:vertical; min-height:64px; }
.ecco-prompt { border:1px solid rgba(127,127,127,.18); border-radius:8px; padding:7px 8px; display:flex; flex-direction:column; gap:6px; }
.ecco-prompt-head { display:flex; align-items:center; gap:6px; }
.ecco-prompt-head .ecco-input { flex:1; min-width:0; }
.ecco-prompt-meta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
/* The per-model picker: one row per library prompt, inline so a long library
   stays scannable instead of becoming a column of full-width blocks. */
.ecco-chips .ecco-toggle { flex:0 1 auto; max-width:100%; padding:3px 7px; border:1px solid rgba(127,127,127,.22); border-radius:7px; background:rgba(127,127,127,.06); }
.ecco-chips .ecco-toggle:hover { background:rgba(127,127,127,.13); }
.ecco-chips .ecco-toggle-label { display:flex; align-items:center; gap:4px; flex-wrap:wrap; }
/* A prompt that cannot send (library-off or still empty) is visibly muted but
   stays tickable, so the selection survives the author finishing the text. */
.ecco-toggle.ecco-prompt-unusable { opacity:.55; }
.ecco-btn { display:inline-flex; align-items:center; gap:5px; border:1px solid rgba(127,127,127,.28); background:rgba(127,127,127,.10); color:inherit; border-radius:7px; padding:5px 10px; font:inherit; font-size:11.5px; cursor:pointer; white-space:nowrap; }
.ecco-btn:hover:not(:disabled) { background:rgba(127,127,127,.2); }
.ecco-btn:disabled { opacity:.45; cursor:default; }
.ecco-btn-sm { padding:2px 7px; font-size:10.5px; }
.ecco-btn-ghost { border-color:transparent; background:transparent; }
.ecco-btn-ghost:hover:not(:disabled) { background:rgba(127,127,127,.16); }
.ecco-btn-primary { border-color:rgba(147,112,219,.55); background:rgba(147,112,219,.20); }
.ecco-on { border-color:rgba(147,112,219,.55); background:rgba(147,112,219,.16); }

.ecco-list { display:flex; flex-direction:column; gap:6px; }
.ecco-card { border:1px solid rgba(127,127,127,.22); border-radius:10px; background:rgba(127,127,127,.045); overflow:hidden; }
.ecco-card.ecco-active { border-color:rgba(147,112,219,.6); background:rgba(147,112,219,.09); }
.ecco-row { display:flex; align-items:center; gap:8px; padding:7px 9px; cursor:pointer; }
.ecco-row:hover { background:rgba(127,127,127,.08); }
.ecco-dot { width:8px; height:8px; border-radius:50%; flex:none; background:rgba(127,127,127,.45); }
.ecco-active .ecco-dot { background:#34d399; box-shadow:0 0 6px rgba(52,211,153,.7); }
.ecco-row-main { flex:1; min-width:0; display:flex; flex-direction:column; gap:1px; }
.ecco-name { font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ecco-title { font-weight:650; font-size:13.5px; letter-spacing:.01em; }
.ecco-meta { display:flex; flex-wrap:wrap; gap:5px; align-items:center; font-size:10.5px; opacity:.66; }
.ecco-rank { font-variant-numeric:tabular-nums; font-weight:600; }
.ecco-cost { font-variant-numeric:tabular-nums; white-space:nowrap; }
.ecco-chevron { opacity:.5; font-size:10px; flex:none; }

.ecco-badge { display:inline-flex; align-items:center; gap:3px; padding:1px 5px; border-radius:5px; font-size:9.5px; font-weight:600; letter-spacing:.02em; text-transform:uppercase; }
.ecco-badge-good { background:rgba(52,211,153,.18); color:#34d399; }
.ecco-badge-warn { background:rgba(245,158,11,.20); color:#f59e0b; }
.ecco-badge-muted { background:rgba(127,127,127,.20); opacity:.8; }
.ecco-badge-accent { background:rgba(147,112,219,.22); color:var(--lumiverse-primary,#a78bfa); }

.ecco-chip { display:inline-flex; align-items:center; gap:4px; padding:1px 3px 1px 6px; border-radius:999px; background:rgba(147,112,219,.16); font-size:10.5px; }
.ecco-chip-muted { background:rgba(127,127,127,.18); }
.ecco-chip-warn { background:rgba(245,158,11,.18); }
.ecco-chip-good { background:rgba(52,211,153,.16); }
.ecco-chip-x { border:0; background:transparent; color:inherit; opacity:.6; cursor:pointer; font-size:12px; line-height:1; padding:0 2px; }
.ecco-chip-x:hover { opacity:1; }
.ecco-chips { display:flex; flex-wrap:wrap; gap:4px; align-items:center; }
.ecco-chip-add { border:1px dashed rgba(127,127,127,.4); background:transparent; color:inherit; border-radius:999px; padding:1px 7px; font-size:10.5px; cursor:pointer; opacity:.75; }
.ecco-chip-add:hover { opacity:1; }

.ecco-section { border:1px solid rgba(127,127,127,.18); border-radius:9px; }
.ecco-section-head { display:flex; align-items:center; gap:6px; padding:6px 8px; cursor:pointer; }
.ecco-section-title { font-weight:600; font-size:11.5px; }
.ecco-section-hint { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:right; }
.ecco-section-caret { opacity:.55; font-size:10px; width:10px; }
.ecco-section-actions { display:flex; gap:4px; }
.ecco-section-body { display:flex; flex-direction:column; gap:8px; padding:0 8px 9px; }

.ecco-detail { display:flex; flex-direction:column; gap:9px; padding:8px 10px 10px; border-top:1px solid rgba(127,127,127,.16); }
.ecco-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(126px, 1fr)); gap:7px 10px; }
.ecco-field { display:flex; flex-direction:column; gap:2px; min-width:0; }
.ecco-field-wide { grid-column:1 / -1; }
.ecco-field-label { font-size:10px; opacity:.62; text-transform:uppercase; letter-spacing:.04em; }
.ecco-field-control { display:flex; align-items:center; gap:4px; }
.ecco-suffix { opacity:.55; font-size:10.5px; }
.ecco-toggle { display:flex; align-items:flex-start; gap:7px; cursor:pointer; }
.ecco-toggle input { margin:1px 0 0; accent-color:var(--lumiverse-primary,#9370DB); }
.ecco-toggle-body { display:flex; flex-direction:column; gap:1px; min-width:0; }
.ecco-toggle-label { font-size:11.5px; }

.ecco-table-wrap { overflow:auto; border:1px solid rgba(127,127,127,.16); border-radius:8px; }
.ecco-table { width:100%; border-collapse:collapse; font-size:10.8px; font-variant-numeric:tabular-nums; }
.ecco-table th { position:sticky; top:0; background:rgba(20,20,24,.92); backdrop-filter:blur(4px); text-align:left; font-weight:600; font-size:10px; text-transform:uppercase; letter-spacing:.03em; opacity:.8; padding:4px 6px; white-space:nowrap; user-select:none; border-bottom:1px solid rgba(127,127,127,.25); }
.ecco-table th:hover { opacity:1; }
.ecco-th-sort { cursor:pointer; }
.ecco-table th.ecco-th-active { opacity:1; color:var(--lumiverse-primary,#a78bfa); }
.ecco-th-dir { margin-left:3px; font-size:8.5px; }
/* Which half of the combined IN/OUT column is sorted. The th is uppercase, so
   this is forced back to lowercase to read as a qualifier, not a label. */
.ecco-th-tag { margin-left:2px; font-size:8px; text-transform:lowercase; opacity:.75; }
.ecco-th-sort:focus-visible { outline:2px solid var(--lumiverse-primary,#9370DB); outline-offset:-2px; }
.ecco-price-sep { opacity:.35; margin:0 1px; }
.ecco-table td { padding:3px 5px; border-bottom:1px solid rgba(127,127,127,.10); white-space:nowrap; }
/* Money columns are tabular-nums; trimming their padding buys the width the
   two action glyphs need without dropping a column. */
.ecco-table td.ecco-right, .ecco-table th.ecco-right { padding-left:3px; padding-right:3px; }
.ecco-table tr:last-child td { border-bottom:0; }
.ecco-table tr.ecco-dim td { opacity:.45; }
.ecco-table tr.ecco-na td { opacity:.55; font-style:italic; }
.ecco-table tr.ecco-alert td { background:rgba(245,158,11,.10); }
/* Row tint by weight precision: the greener the row, the more bits. Order is
   fp32 > fp16/bf16 > fp8/int8 > fp6 > fp4/int4, with unknown kept neutral.
   The Quant column still spells the value, so colour is redundant, never the
   only signal. */
.ecco-table tr.ecco-q32 td { background:rgba(16,185,129,.16); }
.ecco-table tr.ecco-q16 td { background:rgba(52,211,153,.11); }
.ecco-table tr.ecco-q8 td { background:rgba(163,230,53,.09); }
.ecco-table tr.ecco-q6 td { background:rgba(251,191,36,.09); }
.ecco-table tr.ecco-q4 td { background:rgba(248,113,113,.10); }
.ecco-table tr.ecco-qunk td { background:rgba(148,163,184,.05); }
.ecco-table td.ecco-right, .ecco-table th.ecco-right { text-align:right; }
.ecco-table .ecco-prov { display:flex; align-items:center; gap:5px; }
/* The actions column is pinned to the right edge: when the drawer is narrow the
   table scrolls horizontally, and without this the Allow/Exclude buttons — the
   whole point of the column — are the first thing to scroll out of reach. */
.ecco-table td.ecco-state-cell { width:1%; white-space:nowrap; }
/* One speed column: throughput on top, time-to-first-token beneath it. */
.ecco-speed { display:flex; flex-direction:column; align-items:flex-end; line-height:1.15; }
.ecco-speed-tps { font-variant-numeric:tabular-nums; }
.ecco-speed-ttft { font-size:9px; opacity:.55; font-variant-numeric:tabular-nums; }
/* Auto row: the baseline you compare providers against, so it is pinned above
   them and visually separated rather than sorted into a 50-row list. */
.ecco-table tr.ecco-auto-row td {
  background:rgba(147,112,219,.10);
  border-bottom:1px solid rgba(147,112,219,.28);
  font-weight:500;
}
.ecco-table tr.ecco-auto-row.ecco-auto-on td { background:rgba(52,211,153,.09); }
/* Overridden: grey the whole row rather than labelling it. When Auto is not in
   effect every number in it is hypothetical, so it reads as a muted reference,
   not as a live choice you might click. */
.ecco-table tr.ecco-auto-row.ecco-auto-off td { opacity:.42; background:transparent; }
.ecco-table tr.ecco-auto-row.ecco-auto-off:hover td { opacity:.62; }
.ecco-auto-name { letter-spacing:.02em; }
.ecco-price-sep { opacity:.4; margin:0 3px; }
.ecco-price-pair { white-space:nowrap; font-variant-numeric:tabular-nums; }
.ecco-actions-cell {
  padding-left:4px !important; padding-right:4px !important;
  position:sticky; right:0; background:rgba(22,22,27,.97);
  box-shadow:-6px 0 8px -6px rgba(0,0,0,.6);
}
.ecco-table tr.ecco-active .ecco-actions-cell,
.ecco-card.ecco-active .ecco-actions-cell { background:rgba(38,32,52,.97); }
.ecco-actions { display:flex; gap:3px; flex-wrap:nowrap; align-items:center; }

.ecco-empty { padding:14px 10px; text-align:center; opacity:.6; font-size:11.5px; }
.ecco-error { color:#fca5a5; font-size:11px; }
.ecco-warn { color:#f59e0b; font-size:11px; }
.ecco-saved { opacity:.5; font-size:10px; }
.ecco-inline { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.ecco-sep { height:1px; background:rgba(127,127,127,.16); }
@media (max-width:520px) { .ecco-num { width:66px; } .ecco-grid { grid-template-columns:repeat(auto-fit, minmax(112px, 1fr)); } }
`;

// src/picker-cleanup.ts
var PICKER_CLEANUP_STYLE = `
.ecco-lumibooks-hidden { display: none !important; }
[data-ecco-recent] { cursor: pointer; user-select: none; }
[data-ecco-recent]::after { content: "▸"; margin-left: auto; font-size: 10px; opacity: .65; transition: transform .12s ease; }
[data-ecco-recent][aria-expanded="true"]::after { transform: rotate(90deg); }
[data-ecco-recent]:focus-visible { outline: 1px solid var(--lumiverse-primary, #38bdf8); outline-offset: 2px; border-radius: 4px; }
`;
var HIDDEN_CLASS = "ecco-lumibooks-hidden";
var HIDDEN_MARK = "data-ecco-lmb-hidden";
var FILTERED_CLASS = "ecco-lmb-filtered";
var LISTBOX_MARK = "data-ecco-lmb-filtered";
var RECENT_TOGGLE_CLASS = "ecco-recent-toggle";
var RECENT_MARK = "data-ecco-recent";
var RECENT_COLLAPSED = "data-ecco-collapsed";
var LUMIBOOKS_NAME_RE = /^LumiBooks(?:\s*-\s*|\s+Codex\b|\s*$)/i;
var MANAGED_DESCRIPTION_RE = /managed by lumibooks/i;
function isLumibooksBook(book) {
  const meta = book.metadata;
  if (meta && typeof meta === "object") {
    for (const key of Object.keys(meta)) {
      if (key.startsWith("lumibooks_"))
        return true;
    }
  }
  if (typeof book.description === "string" && MANAGED_DESCRIPTION_RE.test(book.description))
    return true;
  return LUMIBOOKS_NAME_RE.test((book.name ?? "").trim());
}
function optionLabel(option) {
  return (option.getAttribute("aria-label") ?? option.textContent ?? "").trim();
}
function isHiddenOption(option) {
  return option.hasAttribute(HIDDEN_MARK) || option.classList.contains(HIDDEN_CLASS) || option.style?.display === "none";
}
function isPickerListbox(listbox) {
  return listbox.getAttribute("role") === "listbox";
}
function popoverForSearchInput(input) {
  const popover = input.parentElement?.parentElement;
  return popover && popover.querySelector(':scope > [role="listbox"]') ? popover : null;
}
function installPickerCleanup(options) {
  const settings = () => options.getSettings?.() ?? { hideLumibooks: true, collapseRecentConnections: true };
  const fetchBooks = options.fetchBooks ?? defaultFetchBooks;
  const fetchExtraHidden = options.fetchExtraHidden ?? (async () => []);
  let disposed = false;
  let allNames = new Set;
  let hiddenNames = new Set;
  let lastBooksAttempt = 0;
  let booksInflight = null;
  const recentTouched = new WeakSet;
  const recentContents = new WeakMap;
  async function loadBooks() {
    if (disposed || !settings().hideLumibooks)
      return;
    const wait = allNames.size > 0 ? 5000 : 30000;
    if (Date.now() - lastBooksAttempt < wait)
      return;
    if (booksInflight)
      return booksInflight;
    lastBooksAttempt = Date.now();
    booksInflight = (async () => {
      try {
        const [books, extra] = await Promise.all([
          fetchBooks(),
          fetchExtraHidden().catch(() => [])
        ]);
        if (disposed)
          return;
        allNames = new Set(books.map((book) => book.name));
        hiddenNames = new Set([
          ...books.filter(isLumibooksBook).map((book) => book.name),
          ...(Array.isArray(extra) ? extra : []).filter((name) => typeof name === "string" && name.length > 0)
        ]);
        decorateAllListboxes();
      } catch {} finally {
        booksInflight = null;
      }
    })();
    return booksInflight;
  }
  function decorateListbox(listbox) {
    if (!settings().hideLumibooks || !isPickerListbox(listbox))
      return;
    loadBooks();
    if (listbox.getAttribute("aria-multiselectable") !== "true") {
      listbox.classList.remove(FILTERED_CLASS);
      listbox.removeAttribute(LISTBOX_MARK);
      return;
    }
    const options = Array.from(listbox.querySelectorAll('[role="option"]'));
    const isLorebookPicker = options.some((option) => allNames.has(optionLabel(option)));
    if (!isLorebookPicker) {
      listbox.classList.remove(FILTERED_CLASS);
      listbox.removeAttribute(LISTBOX_MARK);
      return;
    }
    listbox.classList.add(FILTERED_CLASS);
    listbox.setAttribute(LISTBOX_MARK, "true");
    for (const option of options) {
      const label = optionLabel(option);
      const hide = hiddenNames.has(label) || LUMIBOOKS_NAME_RE.test(label);
      if (hide) {
        option.setAttribute(HIDDEN_MARK, "true");
        option.classList.add(HIDDEN_CLASS);
        option.style.display = "none";
      } else if (option.hasAttribute(HIDDEN_MARK)) {
        option.removeAttribute(HIDDEN_MARK);
        option.classList.remove(HIDDEN_CLASS);
        option.style.display = "";
      }
    }
  }
  function decorateAllListboxes() {
    for (const listbox of Array.from(document.querySelectorAll('[role="listbox"]'))) {
      decorateListbox(listbox);
    }
  }
  function visibleOptions(listbox) {
    return Array.from(listbox.querySelectorAll('[role="option"]')).filter((option) => !isHiddenOption(option));
  }
  function onKeyDown(event) {
    if (!settings().hideLumibooks)
      return;
    const target = event.target;
    if (!target)
      return;
    let listbox = target.closest?.('[role="listbox"]');
    let fromSearch = false;
    if (!listbox && target.tagName === "INPUT") {
      const input = target;
      const popover = popoverForSearchInput(input);
      const candidate = popover?.querySelector(':scope > [role="listbox"]');
      if (candidate) {
        listbox = candidate;
        fromSearch = true;
      }
    }
    if (!listbox || !listbox.hasAttribute(LISTBOX_MARK))
      return;
    const visible = visibleOptions(listbox);
    const isArrow = event.key === "ArrowDown" || event.key === "ArrowUp";
    const isJump = event.key === "Home" || event.key === "End";
    if (fromSearch && isJump)
      return;
    if (isArrow || isJump) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (visible.length === 0)
        return;
      let next;
      if (fromSearch) {
        next = event.key === "ArrowUp" || event.key === "End" ? visible[visible.length - 1] : visible[0];
      } else {
        const current = target.closest?.('[role="option"]');
        const index = current ? visible.indexOf(current) : -1;
        if (event.key === "Home")
          next = visible[0];
        else if (event.key === "End")
          next = visible[visible.length - 1];
        else if (event.key === "ArrowDown")
          next = visible[Math.min(index + 1, visible.length - 1)] ?? visible[0];
        else
          next = visible[Math.max(index - 1, 0)] ?? visible[visible.length - 1];
      }
      next?.focus();
      return;
    }
    if (fromSearch && event.key === "Enter") {
      const active = listbox.querySelector('[role="option"][tabindex="0"]');
      if (active && isHiddenOption(active)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const first = visible[0];
        if (first) {
          first.focus();
          first.click();
        }
      }
    }
  }
  function applyRecent(header) {
    const enabled = settings().collapseRecentConnections;
    const content = header.nextElementSibling;
    if (!enabled) {
      if (header.hasAttribute(RECENT_MARK)) {
        header.classList.remove(RECENT_TOGGLE_CLASS);
        header.removeAttribute("role");
        header.removeAttribute("tabindex");
        header.removeAttribute("aria-expanded");
        header.removeAttribute(RECENT_MARK);
        header.removeAttribute(RECENT_COLLAPSED);
      }
      if (content)
        content.style.display = "";
      recentContents.delete(header);
      return;
    }
    if (!content)
      return;
    if (!header.hasAttribute(RECENT_COLLAPSED))
      header.setAttribute(RECENT_COLLAPSED, "true");
    header.setAttribute(RECENT_MARK, "true");
    header.classList.add(RECENT_TOGGLE_CLASS);
    header.setAttribute("role", "button");
    header.setAttribute("tabindex", "0");
    const collapsed = header.getAttribute(RECENT_COLLAPSED) === "true";
    header.setAttribute("aria-expanded", collapsed ? "false" : "true");
    content.style.display = collapsed ? "none" : "";
    recentContents.set(header, content);
    if (!recentTouched.has(header)) {
      recentTouched.add(header);
      const toggle = () => {
        if (disposed || !settings().collapseRecentConnections)
          return;
        const next = header.getAttribute(RECENT_COLLAPSED) !== "true";
        header.setAttribute(RECENT_COLLAPSED, next ? "true" : "false");
        applyRecent(header);
      };
      header.addEventListener("click", toggle);
      header.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ")
          return;
        event.preventDefault();
        toggle();
      });
    }
  }
  function scanRecent() {
    for (const header of Array.from(document.querySelectorAll('[class*="recentHeader"]'))) {
      applyRecent(header);
    }
  }
  function nodeNeedsScan(node) {
    if (!(node instanceof Element))
      return false;
    if (node.matches('[role="listbox"], [class*="recentHeader"]'))
      return true;
    if (node.querySelector('[role="listbox"], [class*="recentHeader"]'))
      return true;
    return !!node.closest('[role="listbox"]');
  }
  function scanForNode(node) {
    if (!(node instanceof Element))
      return;
    if (node.matches('[role="listbox"]')) {
      decorateListbox(node);
      return;
    }
    const enclosing = node.closest('[role="listbox"]');
    if (enclosing) {
      decorateListbox(enclosing);
      return;
    }
    const recent = node.closest('[class*="recentHeader"]');
    if (recent) {
      applyRecent(recent);
      return;
    }
    for (const listbox of Array.from(node.querySelectorAll('[role="listbox"]'))) {
      decorateListbox(listbox);
    }
    for (const header of Array.from(node.querySelectorAll('[class*="recentHeader"]'))) {
      applyRecent(header);
    }
  }
  let observer = null;
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
    observer = new MutationObserver((mutations) => {
      if (disposed)
        return;
      for (const mutation of mutations) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (nodeNeedsScan(node))
            scanForNode(node);
        }
        const target = mutation.target;
        const group = target?.closest?.('[class*="folderGroup"]');
        if (group) {
          for (const header of Array.from(group.querySelectorAll('[class*="recentHeader"]'))) {
            applyRecent(header);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  document.addEventListener("keydown", onKeyDown, true);
  decorateAllListboxes();
  scanRecent();
  return {
    refresh: () => {
      if (disposed)
        return;
      if (settings().hideLumibooks) {
        for (const listbox of Array.from(document.querySelectorAll('[role="listbox"]'))) {
          decorateListbox(listbox);
        }
      } else {
        for (const listbox of Array.from(document.querySelectorAll('[role="listbox"]'))) {
          listbox.classList.remove(FILTERED_CLASS);
          listbox.removeAttribute(LISTBOX_MARK);
          for (const option of Array.from(listbox.querySelectorAll(`[${HIDDEN_MARK}]`))) {
            option.removeAttribute(HIDDEN_MARK);
            option.classList.remove(HIDDEN_CLASS);
            option.style.display = "";
          }
        }
      }
      scanRecent();
    },
    dispose: () => {
      if (disposed)
        return;
      disposed = true;
      observer?.disconnect();
      observer = null;
      document.removeEventListener("keydown", onKeyDown, true);
      for (const listbox of Array.from(document.querySelectorAll('[role="listbox"]'))) {
        listbox.classList.remove(FILTERED_CLASS);
        listbox.removeAttribute(LISTBOX_MARK);
      }
      for (const option of Array.from(document.querySelectorAll(`[${HIDDEN_MARK}]`))) {
        option.removeAttribute(HIDDEN_MARK);
        option.classList.remove(HIDDEN_CLASS);
        option.style.display = "";
      }
      for (const header of Array.from(document.querySelectorAll('[class*="recentHeader"]'))) {
        if (header.hasAttribute(RECENT_MARK)) {
          header.classList.remove(RECENT_TOGGLE_CLASS);
          header.removeAttribute("role");
          header.removeAttribute("tabindex");
          header.removeAttribute("aria-expanded");
          header.removeAttribute(RECENT_MARK);
          header.removeAttribute(RECENT_COLLAPSED);
        }
        const content = recentContents.get(header) ?? header.nextElementSibling;
        if (content)
          content.style.display = "";
      }
    }
  };
}
async function defaultFetchBooks() {
  const all = [];
  let offset = 0;
  for (let page = 0;page < 50; page++) {
    const res = await fetch(`/api/v1/world-books?limit=200&offset=${offset}`, { credentials: "same-origin" });
    if (!res.ok)
      break;
    const body = await res.json();
    const rows = Array.isArray(body?.data) ? body.data : [];
    all.push(...rows);
    offset += rows.length;
    if (rows.length === 0 || all.length >= (typeof body?.total === "number" ? body.total : all.length))
      break;
  }
  return all;
}

// src/ecco-frontend.ts
var ICON = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l5-5 4 3 6-7 3 3"/><path d="M3 21h18"/><circle cx="8" cy="12" r="1.4"/><circle cx="12" cy="15" r="1.4"/><circle cx="18" cy="8" r="1.4"/></svg>`;
var API = "/api/v1";
var REASONING_EFFORTS = ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max"];
var DEFAULT_REASONING = {
  prefix: `<think>
`,
  suffix: `
`,
  autoParse: true,
  apiReasoning: false,
  reasoningEffort: "auto",
  keepInHistory: 0,
  thinkingDisplay: "auto"
};
var REASONING_TAG_NAMES = ["think", "thinking", "reasoning", "thought"];
function hasDelimiter(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function enforcedParserSettings(settings) {
  return {
    ...settings,
    prefix: hasDelimiter(settings.prefix) ? settings.prefix : DEFAULT_REASONING.prefix,
    suffix: hasDelimiter(settings.suffix) ? settings.suffix : DEFAULT_REASONING.suffix,
    autoParse: true
  };
}
function log(message) {
  try {
    console.log(`[ecco] ${message}`);
  } catch {}
}
async function api(path, init) {
  const res = await fetch(`${API}${path}`, {
    credentials: "same-origin",
    headers: init?.body ? { "Content-Type": "application/json" } : undefined,
    ...init
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.json())?.error ?? "";
    } catch {}
    throw new Error(`${path} → HTTP ${res.status}${detail ? ` (${detail})` : ""}`);
  }
  return res.json();
}
function routingFor(connection) {
  const model = connection.model?.trim();
  if (!model)
    return {};
  return connection.metadata?.nanogpt?.model_overrides?.[model] ?? {};
}
function setRouting(connection, patch) {
  const model = connection.model?.trim();
  const metadata = { ...connection.metadata ?? {} };
  const nanogpt = { ...metadata.nanogpt ?? {} };
  const overrides = { ...nanogpt.model_overrides ?? {} };
  if (model) {
    const next = { ...overrides[model] ?? {}, ...patch };
    for (const key of Object.keys(next)) {
      const value = next[key];
      if (value === undefined || value === "" || Array.isArray(value) && value.length === 0)
        delete next[key];
    }
    if (Object.keys(next).length)
      overrides[model] = next;
    else
      delete overrides[model];
  }
  if (Object.keys(overrides).length)
    nanogpt.model_overrides = overrides;
  else
    delete nanogpt.model_overrides;
  const hasOverride = Object.keys(nanogpt.model_overrides ?? {}).length > 0 || nanogpt.billing_mode === "paygo";
  if (hasOverride)
    metadata.nanogpt = nanogpt;
  else
    delete metadata.nanogpt;
  return metadata;
}
function reasoningSettings(connection) {
  const bound = connection.metadata?.reasoningBindings?.settings;
  if (bound && typeof bound === "object")
    return { ...bound };
  return {
    prefix: `<think>
`,
    suffix: `
`,
    autoParse: true,
    apiReasoning: false,
    reasoningEffort: "auto",
    keepInHistory: 0,
    thinkingDisplay: "auto"
  };
}
function installPresetFollow(ctx) {
  if (!ctx?.state?.get || !ctx.host?.surfaces?.invoke)
    return () => {};
  let disposed = false;
  let timer = null;
  let sequence = 0;
  const stateGet = (id, fallback = null) => {
    try {
      return ctx.state.get(id) ?? fallback;
    } catch {
      return fallback;
    }
  };
  const subscribe = (id, handler) => {
    try {
      const off = ctx.state.subscribe(id, handler);
      return typeof off === "function" ? off : () => {};
    } catch {
      return () => {};
    }
  };
  async function chatPin(chatId) {
    try {
      const res = await fetch(`/api/v1/chats/${encodeURIComponent(chatId)}?messages=false`, {
        credentials: "same-origin"
      });
      if (!res.ok)
        return null;
      const body = await res.json();
      const id = body?.metadata?.connection_profile_id;
      return typeof id === "string" && id ? id : null;
    } catch {
      return null;
    }
  }
  async function applyPreset() {
    const mine = ++sequence;
    const active = stateGet("connections.active", {});
    const profiles = stateGet("connections.profiles", []);
    const chat = stateGet("chat.active", {});
    const chatId = typeof chat?.chatId === "string" ? chat.chatId : null;
    const activeId = typeof active?.activeProfileId === "string" ? active.activeProfileId : null;
    let connectionId = activeId;
    if (chatId) {
      const pinned = await chatPin(chatId);
      if (mine !== sequence)
        return;
      if (pinned && Array.isArray(profiles) && profiles.some((profile) => profile?.id === pinned)) {
        connectionId = pinned;
      }
    }
    if (!connectionId || !Array.isArray(profiles))
      return;
    const connection = profiles.find((profile) => profile?.id === connectionId);
    const linked = typeof connection?.preset_id === "string" ? connection.preset_id.trim() : "";
    if (!linked)
      return;
    let target = linked;
    if (chatId) {
      const query = new URLSearchParams({
        preset_id: linked,
        connection_id: connectionId
      });
      const personaId = stateGet("persona.activeId", null);
      if (typeof personaId === "string" && personaId)
        query.set("persona_id", personaId);
      try {
        const res = await fetch(`/api/v1/preset-profiles/resolve/${encodeURIComponent(chatId)}?${query.toString()}`, { credentials: "same-origin" });
        if (res.ok) {
          const resolved = await res.json();
          if (typeof resolved?.preset_id === "string" && resolved.preset_id)
            target = resolved.preset_id;
        }
      } catch {}
    }
    if (disposed || mine !== sequence)
      return;
    const current = stateGet("loom.activePresetId", null);
    if (!target || target === current)
      return;
    await ctx.host.surfaces.invoke({ kind: "entity_action", id: "switch_preset" }, { presetId: target });
  }
  function schedule() {
    if (disposed || timer !== null)
      return;
    timer = setTimeout(() => {
      timer = null;
      applyPreset().catch(() => {});
    }, 80);
  }
  const offs = [
    subscribe("chat.active", schedule),
    subscribe("connections.active", schedule),
    subscribe("connections.profiles", schedule),
    subscribe("persona.activeId", schedule)
  ];
  schedule();
  return () => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    for (const off of offs) {
      try {
        off();
      } catch {}
    }
  };
}
function setupEcco(ctx) {
  ctx.dom.addStyle(ECCO_STYLE + PICKER_CLEANUP_STYLE);
  const stopPresetFollow = installPresetFollow(ctx);
  const tab = ctx.ui.registerDrawerTab({
    id: "ecco",
    title: "Ecco",
    shortName: "Ecco",
    iconSvg: ICON,
    headerTitle: "Ecco",
    description: "Connection ranks, allowed providers, per-connection samplers and reasoning",
    keywords: ["ecco", "connection", "nanogpt", "provider", "ranking", "price", "idr", "sampler", "reasoning", "rank"]
  });
  let hiddenSeq = 0;
  const pendingHidden = new Map;
  const fetchProofsheetHidden = () => new Promise((resolve) => {
    const requestId = ++hiddenSeq;
    pendingHidden.set(requestId, resolve);
    try {
      ctx.sendToBackend({ type: "ecco:hidden-books", requestId });
    } catch {
      pendingHidden.delete(requestId);
      resolve([]);
      return;
    }
    setTimeout(() => {
      if (pendingHidden.delete(requestId))
        resolve([]);
    }, 5000);
  });
  let config = normalizeConfig(null);
  const pickerCleanup = installPickerCleanup({
    getSettings: () => ({
      hideLumibooks: config.hideLumibooksInPickers !== false,
      collapseRecentConnections: config.collapseRecentConnections !== false
    }),
    fetchExtraHidden: fetchProofsheetHidden
  });
  let connections = [];
  let activeProfileId = null;
  let search = "";
  const expanded = new Set;
  const discovery = new Map;
  const speeds = new Map;
  const rankedCache = new Map;
  let modelRankCache = {};
  let loadingConnections = false;
  let lastError = null;
  let localDirty = false;
  let configReceived = false;
  let connectionsLoaded = false;
  let guardInFlight = null;
  let guardResult = null;
  let panelBuilt = false;
  const root = h("div", { class: "ecco-root" });
  const tagInterceptorDisposers = [];
  for (const tagName of REASONING_TAG_NAMES) {
    try {
      const dispose = ctx.messages?.registerTagInterceptor?.({ tagName, removeFromMessage: true }, () => {});
      if (typeof dispose === "function")
        tagInterceptorDisposers.push(dispose);
    } catch {}
  }
  const configSignature = (value) => JSON.stringify(value);
  function applyIncomingConfig(next) {
    const normalized = normalizeConfig(next);
    if (!localDirty && configSignature(normalized) === configSignature(config))
      return;
    localDirty = false;
    config = normalized;
    pickerCleanup.refresh();
    recomputeRanks();
    render();
  }
  function mergeLocal(patch) {
    config = normalizeConfig({
      ...config,
      ...patch,
      usage: { ...config.usage, ...patch.usage ?? {} },
      rankConfig: {
        ...config.rankConfig,
        ...patch.rankConfig ?? {},
        precisionMultipliers: {
          ...config.rankConfig.precisionMultipliers,
          ...patch.rankConfig?.precisionMultipliers ?? {}
        }
      },
      ui: { ...config.ui, ...patch.ui ?? {} },
      connections: patch.connections ? { ...config.connections, ...patch.connections } : config.connections
    });
    localDirty = true;
    pickerCleanup.refresh();
    recomputeRanks();
  }
  function patchConfig(patch) {
    mergeLocal(patch);
    ctx.sendToBackend({ type: "ecco:patch", patch });
    render();
  }
  function sectionState(id, fallback = false) {
    const stored = config.ui.sectionOpen?.[id];
    return typeof stored === "boolean" ? stored : fallback;
  }
  function setSectionState(id, open) {
    patchConfig({ ui: { ...config.ui, sectionOpen: { ...config.ui.sectionOpen, [id]: open } } });
  }
  const unsubscribeBackend = ctx.onBackendMessage((payload) => {
    if (payload?.type === "ecco:config" && payload.config) {
      configReceived = true;
      applyIncomingConfig(payload.config);
      maybeRunGuard();
      return;
    }
    if (payload?.type === "ecco:hidden-books") {
      const resolve = pendingHidden.get(Number(payload.requestId));
      if (resolve) {
        pendingHidden.delete(Number(payload.requestId));
        resolve(Array.isArray(payload.hidden) ? payload.hidden.filter((n) => typeof n === "string") : []);
      }
      return;
    }
    if (payload?.type === "ecco:speed") {
      const connectionId = payload.connectionId;
      const data = payload.data;
      if (!connectionId || !data)
        return;
      const providers = new Map;
      for (const row of Array.isArray(data.providers) ? data.providers : []) {
        if (row?.provider)
          providers.set(String(row.provider).toLowerCase(), row);
      }
      speeds.set(connectionId, {
        status: data.ok ? "ready" : "error",
        autoTps: typeof data.autoTps === "number" ? data.autoTps : null,
        autoTtftMs: typeof data.autoTtftMs === "number" ? data.autoTtftMs : null,
        providers,
        fetchedAt: typeof data.fetchedAt === "number" ? data.fetchedAt : null,
        error: typeof data.error === "string" ? data.error : undefined
      });
      render();
    }
  });
  function syncActiveFromHost() {
    const fallback = () => connections.find((c) => c.is_default)?.id ?? connections[0]?.id ?? null;
    try {
      const state = ctx.connections?.getActive?.();
      if (state && typeof state === "object" && "activeProfileId" in state) {
        activeProfileId = state.activeProfileId ?? fallback();
        return;
      }
    } catch {}
    activeProfileId = fallback();
  }
  async function loadConnections() {
    loadingConnections = true;
    lastError = null;
    render();
    try {
      const page = await api("/connections?limit=500");
      connections = page.data ?? [];
      syncActiveFromHost();
      for (const connection of connections) {
        if (connection.provider !== "nanogpt" || !connection.model?.trim())
          continue;
        const key = `${connection.id}::${connection.model}`;
        const existing = discovery.get(connection.id);
        if (existing?.key === key && existing.status !== "error")
          continue;
        discovery.set(connection.id, { status: "idle", key });
      }
    } catch (err) {
      lastError = err?.message ?? String(err);
      connections = [];
    } finally {
      loadingConnections = false;
      connectionsLoaded = true;
      render();
      fillDiscoveries();
      maybeRunGuard();
    }
  }
  async function fillDiscoveries() {
    if (!panelBuilt)
      return;
    const pending = connections.filter((connection) => {
      if (connection.provider !== "nanogpt" || !connection.model?.trim())
        return false;
      const entry = discovery.get(connection.id);
      return !entry || entry.status === "idle";
    });
    const queue = [...pending];
    let changed = false;
    const worker = async () => {
      for (;; ) {
        const connection = queue.shift();
        if (!connection)
          return;
        const entry = discovery.get(connection.id);
        if (!entry || entry.status === "loading")
          continue;
        entry.status = "loading";
        try {
          const data = await api("/nanogpt/providers/preview", {
            method: "POST",
            body: JSON.stringify({ connection_id: connection.id, model: connection.model })
          });
          entry.status = "ready";
          entry.data = data;
        } catch (err) {
          entry.status = "error";
          entry.error = err?.message ?? String(err);
        }
        changed = true;
        recomputeRanks();
        render();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (changed)
      recomputeRanks();
  }
  function requestSpeeds(connection) {
    const model = connection.model?.trim();
    if (!model)
      return;
    const existing = speeds.get(connection.id);
    if (existing && (existing.status === "loading" || existing.status === "ready"))
      return;
    speeds.set(connection.id, {
      status: "loading",
      autoTps: null,
      autoTtftMs: null,
      providers: new Map,
      fetchedAt: null
    });
    ctx.sendToBackend({ type: "ecco:speed", connectionId: connection.id, model });
  }
  async function refreshConnection(connection) {
    const entry = discovery.get(connection.id);
    if (entry)
      entry.status = "idle";
    await fillDiscoveries();
  }
  function allowedFor(connection) {
    const only = routingFor(connection).only;
    return Array.isArray(only) ? only : [];
  }
  function rankedFor(connection) {
    const entry = discovery.get(connection.id);
    if (!entry?.data?.providers)
      return [];
    const rows = entry.data.providers;
    return rankProviders(rows, allowedFor(connection), config.rankConfig ?? DEFAULT_RANK_CONFIG, {
      autoTps: entry.data.autoTps
    });
  }
  function recomputeRanks() {
    rankedCache.clear();
    for (const connection of connections) {
      const ranked = rankedFor(connection);
      if (ranked.length)
        rankedCache.set(connection.id, ranked);
    }
    const entries = connections.filter((connection) => connection.provider === "nanogpt").map((connection) => {
      const ranked = rankedCache.get(connection.id) ?? [];
      const average = allowedAverageCost(ranked);
      return {
        connectionId: connection.id,
        model: connection.model,
        averageCost: average,
        rank: null,
        providerCount: ranked.filter((row) => row.rank !== null).length
      };
    });
    rankModels(entries);
    modelRankCache = Object.fromEntries(entries.map((entry) => [entry.connectionId, entry.rank ?? -1]));
  }
  function alertsFor(connection) {
    const ranked = rankedCache.get(connection.id) ?? [];
    const allowed = new Set(allowedFor(connection));
    const ignored = config.connections[connection.id]?.ignoredPromos ?? {};
    const now = Date.now();
    return ranked.filter((row) => {
      if (row.provider in ignored && (ignored[row.provider] ?? 0) > now)
        return false;
      if (allowed.has(row.provider) || row.available === false)
        return false;
      return row.promo || row.cheaperThanAllowed;
    });
  }
  async function saveConnectionMetadata(connection, metadata) {
    try {
      const updated = await api(`/connections/${connection.id}`, {
        method: "PUT",
        body: JSON.stringify({ metadata })
      });
      const index = connections.findIndex((item) => item.id === connection.id);
      if (index >= 0)
        connections[index] = { ...connections[index], ...updated, metadata: updated.metadata ?? metadata };
      recomputeRanks();
      render();
    } catch (err) {
      ctx.toast?.error?.(`Could not save connection: ${err?.message ?? err}`);
    }
  }
  async function guardTemplate() {
    try {
      const row = await api("/settings/unboundReasoningSettings");
      if (row?.value && typeof row.value === "object") {
        return enforcedParserSettings({ ...DEFAULT_REASONING, ...row.value });
      }
    } catch {}
    return enforcedParserSettings({ ...DEFAULT_REASONING });
  }
  function guardSettingsFor(connection, template) {
    const settings = connection.metadata?.reasoningBindings?.settings;
    if (!settings || typeof settings !== "object")
      return { ...template };
    const next = { ...settings };
    let changed = false;
    if (!hasDelimiter(next.prefix)) {
      next.prefix = template.prefix;
      changed = true;
    }
    if (!hasDelimiter(next.suffix)) {
      next.suffix = template.suffix;
      changed = true;
    }
    if (typeof next.autoParse !== "boolean") {
      next.autoParse = true;
      changed = true;
    }
    return changed ? next : null;
  }
  async function runReasoningGuard(force = false) {
    if (config.reasoningGuard === false && !force)
      return;
    if (guardInFlight)
      return guardInFlight;
    const run = async () => {
      const template = await guardTemplate();
      let repaired = 0;
      for (const connection of [...connections]) {
        const settings = guardSettingsFor(connection, template);
        if (!settings)
          continue;
        const metadata = {
          ...connection.metadata ?? {},
          reasoningBindings: {
            ...connection.metadata?.reasoningBindings ?? {},
            settings
          }
        };
        try {
          const updated = await api(`/connections/${connection.id}`, {
            method: "PUT",
            body: JSON.stringify({ metadata })
          });
          const index = connections.findIndex((item) => item.id === connection.id);
          if (index >= 0) {
            connections[index] = {
              ...connections[index],
              ...updated,
              metadata: updated.metadata ?? metadata
            };
          }
          repaired += 1;
        } catch (err) {
          log(`reasoning guard skipped ${connection.name}: ${err?.message ?? err}`);
        }
      }
      guardResult = repaired ? `${repaired} connection${repaired === 1 ? "" : "s"} repaired` : "all connections already have a working parser binding";
      render();
    };
    guardInFlight = run().finally(() => {
      guardInFlight = null;
    });
    return guardInFlight;
  }
  function maybeRunGuard() {
    if (!configReceived || !connectionsLoaded || config.reasoningGuard === false)
      return;
    runReasoningGuard();
  }
  function updateRouting(connection, patch) {
    saveConnectionMetadata(connection, setRouting(connection, patch));
  }
  function clearRouting(connection) {
    const model = connection.model?.trim();
    if (!model)
      return;
    const metadata = { ...connection.metadata ?? {} };
    const nanogpt = { ...metadata.nanogpt ?? {} };
    const overrides = { ...nanogpt.model_overrides ?? {} };
    delete overrides[model];
    if (Object.keys(overrides).length)
      nanogpt.model_overrides = overrides;
    else
      delete nanogpt.model_overrides;
    if (Object.keys(nanogpt.model_overrides ?? {}).length || nanogpt.billing_mode === "paygo")
      metadata.nanogpt = nanogpt;
    else
      delete metadata.nanogpt;
    saveConnectionMetadata(connection, metadata);
  }
  function toggleListEntry(connection, key, provider) {
    const current = routingFor(connection)[key];
    const list = Array.isArray(current) ? [...current] : [];
    const index = list.indexOf(provider);
    if (index >= 0)
      list.splice(index, 1);
    else
      list.push(provider);
    updateRouting(connection, { [key]: list });
  }
  function setSamplers(connectionId, samplers) {
    patchConfig({
      connections: {
        ...config.connections,
        [connectionId]: { ...config.connections[connectionId] ?? { ignoredPromos: {} }, samplers }
      }
    });
  }
  function ignoreForToday(connection, provider) {
    const end = new Date;
    end.setHours(23, 59, 59, 999);
    const existing = config.connections[connection.id] ?? { samplers: DEFAULT_SAMPLERS, ignoredPromos: {} };
    patchConfig({
      connections: {
        ...config.connections,
        [connection.id]: { ...existing, ignoredPromos: { ...existing.ignoredPromos, [provider]: end.getTime() } }
      }
    });
  }
  function setReasoning(connection, patch) {
    const settings = { ...reasoningSettings(connection), ...patch };
    const metadata = {
      ...connection.metadata ?? {},
      reasoningBindings: { ...connection.metadata?.reasoningBindings ?? {}, settings }
    };
    saveConnectionMetadata(connection, metadata);
  }
  let rankButton = null;
  function renderToolbar() {
    if (!searchInput) {
      searchInput = h("input", {
        class: "ecco-input ecco-search",
        type: "search",
        placeholder: "Filter connections, models, providers…",
        value: search
      });
      searchInput.addEventListener("input", () => {
        search = searchInput.value;
        renderList();
      });
    }
    rankButton = h("button", {
      class: `ecco-btn ecco-btn-sm ${config.ui.showRank ? "ecco-on" : ""}`,
      type: "button",
      title: "Show or hide the model price rank in each connection row",
      text: config.ui.showRank ? "Rank on" : "Rank off",
      onClick: () => {
        patchConfig({ ui: { ...config.ui, showRank: !config.ui.showRank } });
      }
    });
    return h("div", { class: "ecco-toolbar" }, searchInput, button("Reload", () => {
      discovery.clear();
      rankedCache.clear();
      loadConnections();
    }, { variant: "small" }), button("Refresh providers", () => {
      for (const entry of discovery.values())
        entry.status = "idle";
      fillDiscoveries();
    }, { variant: "small", title: "Re-fetch every NanoGPT provider list" }), rankButton);
  }
  function renderAlerts(connection) {
    const alerts = alertsFor(connection);
    if (!alerts.length)
      return null;
    const rows = alerts.slice(0, 6).map((row) => h("div", { class: "ecco-inline" }, h("span", { class: "ecco-name", text: row.displayName || row.provider }), row.promo ? badge(`promo ${row.promoDiscountPct}%`, "warn") : null, row.cheaperThanAllowed ? badge("cheaper", "good") : null, row.cost ? h("span", { class: "ecco-cost ecco-sub", text: formatIdr(row.cost.typ, config.idrRate), title: `Typical session · ${formatUsd(row.cost.typ)}` }) : null, h("span", { style: "flex:1" }), button("Allow", () => toggleListEntry(connection, "only", row.provider), { variant: "small" }), button("Ignore today", () => ignoreForToday(connection, row.provider), { variant: "small", title: "Hide this suggestion until midnight" })));
    const sectionId = `alerts:${connection.id}`;
    return section(`Cheaper / promo providers (${alerts.length})`, rows, {
      hint: "not in your allowed list",
      id: sectionId,
      open: sectionState(sectionId, true),
      onToggle: (open) => setSectionState(sectionId, open)
    });
  }
  function autoRouteFor(connection) {
    const entry = discovery.get(connection.id);
    const raw = entry?.data?.defaultPrice;
    if (!raw || typeof raw.inputPer1kTokens !== "number" || typeof raw.outputPer1kTokens !== "number")
      return null;
    const price = {
      inputPer1kTokens: raw.inputPer1kTokens,
      outputPer1kTokens: raw.outputPer1kTokens,
      cacheReadInputPer1kTokens: typeof raw.cacheReadInputPer1kTokens === "number" ? raw.cacheReadInputPer1kTokens : undefined
    };
    const cost = costBandFromPrice(price, config.rankConfig ?? DEFAULT_RANK_CONFIG);
    const typ = cost?.typ ?? null;
    const priced = (entry?.data?.providers ?? []).filter((row) => {
      const eff = row.effectivePricing?.effective_price ?? row.pricing;
      return typeof eff?.inputPer1kTokens === "number";
    });
    let rank = null;
    if (typ !== null && priced.length) {
      const all = priced.map((row) => sessionCostBand(row, config.rankConfig ?? DEFAULT_RANK_CONFIG)?.typ ?? Number.POSITIVE_INFINITY).filter((value) => Number.isFinite(value));
      if (all.length) {
        rank = all.filter((value) => value < typ).length + 1;
      }
    }
    const routing = routingFor(connection);
    const kept = !routing.only && !routing.ignore && !routing.order && !routing.sort && routing.allow_fallbacks !== false;
    return { price, cost, rank, providerCount: priced.length, kept };
  }
  function renderProviderTable(connection) {
    const entry = discovery.get(connection.id);
    if (!entry || entry.status === "loading" || entry.status === "idle") {
      return h("div", { class: "ecco-empty", text: "Loading providers…" });
    }
    if (entry.status === "error") {
      return h("div", { class: "ecco-error", text: `Provider list unavailable: ${entry.error ?? "unknown error"}` });
    }
    const data = entry.data;
    if (!data?.providers?.length) {
      return h("div", { class: "ecco-empty", text: "No provider list for this model." });
    }
    const ranked = rankedCache.get(connection.id) ?? rankedFor(connection);
    const allowList = allowedFor(connection);
    const allowed = new Set(allowList);
    const hasAllowList = allowList.length > 0;
    const excluded = new Set(Array.isArray(routingFor(connection).ignore) ? routingFor(connection).ignore : []);
    const showUnavailable = config.ui.showUnavailable;
    const visible = ranked.filter((row) => showUnavailable || row.available !== false);
    const speed = speeds.get(connection.id);
    const speedFor = (provider) => speed?.providers.get(String(provider).toLowerCase());
    const speedReady = speed?.status === "ready";
    const hasAnySpeed = speedReady && [...speed?.providers.values() ?? []].some((row) => typeof row.tps === "number" || typeof row.ttftMs === "number");
    const showSpeed = hasAnySpeed;
    const sortBy = config.ui.sortBy;
    const sortAsc = config.ui.sortDir !== "desc";
    const pricePerMillion = (row, kind) => {
      const price = row.effectivePricing?.effective_price ?? row.pricing;
      const per1k = kind === "in" ? price?.inputPer1kTokens : price?.outputPer1kTokens;
      const value = perMillion(typeof per1k === "number" ? per1k : null);
      return typeof value === "number" ? value : NaN;
    };
    const comparators = {
      name: (a, b) => (a.displayName || a.provider).localeCompare(b.displayName || b.provider),
      in: (a, b) => pricePerMillion(a, "in") - pricePerMillion(b, "in"),
      out: (a, b) => pricePerMillion(a, "out") - pricePerMillion(b, "out"),
      session: (a, b) => (a.cost?.typ ?? NaN) - (b.cost?.typ ?? NaN),
      speed: (a, b) => (speedFor(a.provider)?.tps ?? NaN) - (speedFor(b.provider)?.tps ?? NaN),
      rank: (a, b) => {
        const ra = a.rank ?? Number.POSITIVE_INFINITY;
        const rb = b.rank ?? Number.POSITIVE_INFINITY;
        return ra !== rb ? ra - rb : (a.cost?.typ ?? NaN) - (b.cost?.typ ?? NaN);
      }
    };
    const compare = comparators[sortBy] ?? comparators.rank;
    const sorted = [...visible].sort((a, b) => {
      const cmp = compare(a, b);
      if (Number.isNaN(cmp))
        return 0;
      return sortAsc ? cmp : -cmp;
    });
    const applySort = (key) => {
      const nextDir = sortBy === key && sortAsc ? "desc" : "asc";
      patchConfig({ ui: { ...config.ui, sortBy: key, sortDir: nextDir } });
    };
    const priceSortStates = [
      { key: "in", dir: "asc" },
      { key: "in", dir: "desc" },
      { key: "out", dir: "asc" },
      { key: "out", dir: "desc" }
    ];
    const priceSortIndex = priceSortStates.findIndex((state) => state.key === sortBy && state.dir === (sortAsc ? "asc" : "desc"));
    const priceSortActive = priceSortIndex >= 0;
    const cyclePriceSort = () => {
      const next = priceSortStates[(priceSortIndex + 1) % priceSortStates.length];
      patchConfig({ ui: { ...config.ui, sortBy: next.key, sortDir: next.dir } });
    };
    const sortHeader = (label, cls, active, dirAsc, onSort, hint, tag) => {
      const marks = active ? [
        h("span", { class: "ecco-th-dir", text: dirAsc ? "▲" : "▼" }),
        tag ? h("span", { class: "ecco-th-tag", text: tag }) : null
      ] : [];
      return h("th", {
        class: `${cls} ecco-th-sort ${active ? "ecco-th-active" : ""}`.trim(),
        title: active ? `${hint}, ${dirAsc ? "ascending" : "descending"} — click to cycle` : `Click to sort by ${hint}`,
        role: "button",
        tabindex: "0",
        "aria-sort": active ? dirAsc ? "ascending" : "descending" : "none",
        onClick: onSort,
        onKeydown: (event) => {
          if (event.key !== "Enter" && event.key !== " ")
            return;
          event.preventDefault();
          onSort();
        }
      }, h("span", { class: "ecco-th-label", text: label }), ...marks);
    };
    const header = (label, key, cls = "") => {
      if (!key)
        return h("th", { class: cls, text: label });
      return sortHeader(label, cls, sortBy === key, sortAsc, () => applySort(key), label.toLowerCase());
    };
    const auto = autoRouteFor(connection);
    const autoRow = auto ? h("tr", {
      class: `ecco-auto-row${auto.kept ? " ecco-auto-on" : " ecco-auto-off"}`,
      title: auto.kept ? "This model uses NanoGPT automatic routing, billed at the default price" : "Unavailable: the routing controls below override automatic routing. Clear them to use Auto."
    }, h("td", null, h("span", { class: "ecco-prov" }, h("span", { class: "ecco-auto-name", text: "Auto" }))), h("td", {
      class: "ecco-sub",
      text: auto.rank === null ? "—" : auto.rank === 1 ? "cheapest" : `#${auto.rank}/${auto.providerCount + 1}`,
      title: auto.rank === null ? "No priced providers to compare against" : `Auto is position ${auto.rank} of ${auto.providerCount + 1} by this session's cost ` + `(${auto.providerCount} priced providers + Auto)`
    }), h("td", { class: "ecco-right ecco-price-pair" }, h("span", { text: money(perMillion(auto.price.inputPer1kTokens)) }), h("span", { class: "ecco-price-sep", text: "/" }), h("span", { text: money(perMillion(auto.price.outputPer1kTokens)) })), h("td", { class: "ecco-right ecco-cost", text: auto.cost ? formatIdr(auto.cost.typ, config.idrRate) : "—" }), showSpeed ? speedCell(speed && (speed.autoTps !== null || speed.autoTtftMs !== null) ? { provider: "auto", tps: speed.autoTps, ttftMs: speed.autoTtftMs } : undefined, "Auto is a blended route, so this is NanoGPT's own aggregate for it") : null, h("td", { class: "ecco-sub", text: "—", title: "Auto may route to any quantization" }), h("td", {
      class: "ecco-state-cell",
      title: auto.kept ? "No routing controls are set, so this model is billed at the default price" : "Restore automatic routing by removing every routing control for this model"
    }, auto.kept ? badge("on", "good") : badge("set", "warn")), h("td", { class: "ecco-actions-cell" }, h("span", { class: "ecco-actions" }, button("⟲", () => clearRouting(connection), {
      variant: "small",
      width: 24,
      disabled: auto.kept,
      title: auto.kept ? "Already using automatic routing" : "Clear this model's provider controls and go back to automatic routing",
      ariaLabel: "Restore automatic routing"
    })))) : null;
    const table = h("table", { class: "ecco-table" }, h("thead", null, h("tr", null, header("Provider", "name"), sortHeader("Score", "", sortBy === "rank", sortAsc, () => applySort("rank"), "score / rank"), sortHeader("IN/OUT $/1M", "ecco-right", priceSortActive, sortAsc, cyclePriceSort, "input and output price", priceSortActive ? sortBy === "in" ? "in" : "out" : undefined), header("IDR", "session", "ecco-right"), showSpeed ? header("Tok/s", "speed", "ecco-right") : null, header("Quant"), header("State"), header(""))), h("tbody", null, autoRow, ...sorted.map((row) => {
      const isAllowed = allowedSetHas(allowed, row.provider);
      const isExcluded = excluded.has(row.provider);
      const quant = row.quantization && row.quantization !== "unknown" ? row.quantization : "?";
      const cls = row.available === false ? "ecco-na" : isAllowed ? "" : "ecco-dim";
      const quantTier = quantizationTier(row.quantization).toLowerCase();
      const price = row.effectivePricing?.effective_price ?? row.pricing;
      return h("tr", {
        class: `${cls} ecco-${quantTier}`.trim(),
        title: row.available === false ? "Provider reports itself unavailable right now" : undefined
      }, h("td", null, h("span", { class: "ecco-prov" }, h("span", { text: row.displayName || row.provider }), row.promo ? badge(`promo ${row.promoDiscountPct}%`, "warn") : null)), h("td", {
        class: "ecco-sub",
        text: scoreLabel(row),
        title: [
          row.rank === null ? "Unranked" : `Rank #${row.rank} of the allowed providers`,
          "~ = precision-adjusted score"
        ].join(" · ")
      }), h("td", { class: "ecco-right ecco-price-pair" }, h("span", { text: money(perMillion(price?.inputPer1kTokens)) }), h("span", { class: "ecco-price-sep", text: "/" }), h("span", { text: money(perMillion(price?.outputPer1kTokens)) })), h("td", { class: "ecco-right ecco-cost", text: row.cost ? formatIdr(row.cost.typ, config.idrRate) : "—" }), showSpeed ? speedCell(speedFor(row.provider)) : null, h("td", {
        class: "ecco-sub",
        text: quant,
        title: quant === "?" ? `Precision unknown — rank multiplier ×${row.precisionMult.toFixed(2)} · row tint neutral` : `Precision ${quant} — rank multiplier ×${row.precisionMult.toFixed(2)} · higher precision, greener row`
      }), h("td", {
        class: "ecco-state-cell",
        title: row.available === false ? "Provider reports itself unavailable right now" : isExcluded ? "Excluded from routing for this model" : isAllowed ? hasAllowList ? "In the allowed list" : "Eligible — no allow-list set" : "Not allowed (an allow-list is in effect)"
      }, row.available === false ? badge("down", "muted") : isExcluded ? badge("excl", "warn") : isAllowed ? badge(hasAllowList ? "allow" : "elig", "good") : badge("off", "muted")), h("td", { class: "ecco-actions-cell" }, h("span", { class: "ecco-actions" }, button(isAllowed ? "✓" : "+", () => toggleListEntry(connection, "only", row.provider), {
        variant: "small",
        title: isAllowed ? `Allowed — click to remove ${row.displayName || row.provider} from the allow-list` : `Allow only ${row.displayName || row.provider} for this model`,
        width: 24,
        active: isAllowed,
        ariaLabel: isAllowed ? "Remove from allowed list" : "Add to allowed list"
      }), button(isExcluded ? "✕" : "⊘", () => toggleListEntry(connection, "ignore", row.provider), {
        variant: "small",
        title: isExcluded ? `Excluded — click to unblock ${row.displayName || row.provider}` : `Exclude ${row.displayName || row.provider} for this model`,
        width: 24,
        active: isExcluded,
        ariaLabel: isExcluded ? "Remove from excluded list" : "Add to excluded list"
      }))));
    })));
    const footer = h("div", { class: "ecco-inline ecco-sub" }, h("span", { text: `${ranked.filter((row) => row.available !== false).length} available` }), h("span", { text: "·" }), h("span", { text: `${ranked.filter((row) => row.available === false).length} unavailable` }), h("span", { text: "·" }), h("span", {
      text: hasAllowList ? `${allowed.size} allowed` : "no allow-list — all eligible",
      title: hasAllowList ? "Only providers in your allowed list are ranked." : "Nothing is restricted yet. Use Allow on a row to restrict this model."
    }), h("span", { style: "flex:1" }), toggleRow("Show unavailable", showUnavailable, (next) => patchConfig({ ui: { ...config.ui, showUnavailable: next } })));
    return h("div", { style: "display:flex;flex-direction:column;gap:6px" }, h("div", { class: "ecco-table-wrap" }, table), footer);
  }
  function allowedSetHas(set, provider) {
    return set.size === 0 ? true : set.has(provider);
  }
  function scoreLabel(row) {
    if (row.score === null)
      return "—";
    const parts = [row.score.toFixed(2)];
    if (row.competence !== null && Math.abs(row.competence - row.score) > 0.005)
      parts.push("~");
    return parts.join(" ");
  }
  function speedCell(entry, note) {
    const tps = typeof entry?.tps === "number" ? entry.tps : null;
    const ttft = typeof entry?.ttftMs === "number" ? entry.ttftMs : null;
    if (tps === null && ttft === null) {
      return h("td", {
        class: "ecco-right ecco-sub",
        text: "—",
        title: note ?? "NanoGPT publishes no measurement for this provider"
      });
    }
    return h("td", {
      class: "ecco-right ecco-speed",
      title: [
        note,
        tps !== null ? `${tps.toFixed(0)} tokens/sec (recent average)` : null,
        ttft !== null ? `${(ttft / 1000).toFixed(2)}s to first token` : null
      ].filter(Boolean).join(" · ")
    }, h("span", { class: "ecco-speed-tps", text: tps !== null ? tps.toFixed(0) : "—" }), ttft !== null ? h("span", { class: "ecco-speed-ttft", text: `${(ttft / 1000).toFixed(2)}s` }) : null);
  }
  function money(value) {
    if (value === null)
      return "—";
    const text = value < 0.01 ? value.toFixed(4) : value.toFixed(3);
    return `$${text.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")}`;
  }
  function renderRouting(connection) {
    const entry = discovery.get(connection.id);
    const providers = (entry?.data?.providers ?? []).map((row) => row.provider);
    const labelFor = (provider) => {
      const row = (entry?.data?.providers ?? []).find((item) => item.provider === provider);
      return row?.displayName || provider;
    };
    const routing = routingFor(connection);
    const allowed = Array.isArray(routing.only) ? routing.only : [];
    const excluded = Array.isArray(routing.ignore) ? routing.ignore : [];
    const order = Array.isArray(routing.order) ? routing.order : [];
    const chipList = (values, key, tone, emptyText, pool) => {
      const box = h("div", { class: "ecco-chips" });
      if (!values.length)
        box.append(h("span", { class: "ecco-hint", text: emptyText }));
      for (const value of values) {
        box.append(chip(labelFor(value), { tone, title: value, onRemove: () => toggleListEntry(connection, key, value) }));
      }
      const candidates = pool.filter((provider) => !values.includes(provider));
      if (candidates.length) {
        const select = h("select", { class: "ecco-input ecco-select", style: "padding:2px 5px;font-size:10.5px" });
        select.append(h("option", { value: "", text: "+ add" }));
        for (const provider of candidates) {
          select.append(h("option", { value: provider, text: labelFor(provider) }));
        }
        select.addEventListener("change", () => {
          if (!select.value)
            return;
          const next = [...values, select.value];
          updateRouting(connection, { [key]: next });
        });
        box.append(select);
      }
      return box;
    };
    const fallbackEnabled = routing.allow_fallbacks !== false;
    const pools = providers;
    const routingId = `routing:${connection.id}`;
    const orderId = `order:${connection.id}`;
    return section("Provider routing", [
      h("div", { class: "ecco-field" }, h("span", { class: "ecco-field-label", text: "Allowed (only these)" }), chipList(allowed, "only", "good", "No restriction — every available provider is eligible.", pools)),
      h("div", { class: "ecco-field" }, h("span", { class: "ecco-field-label", text: "Excluded (never)" }), chipList(excluded, "ignore", "warn", "Nothing excluded.", pools)),
      toggleRow("Allow provider fallbacks", fallbackEnabled, (next) => updateRouting(connection, { allow_fallbacks: next ? undefined : false }), "When off, a failed allowed provider fails the request instead of failing over."),
      section("Preferred order (soft)", [
        chipList(order, "order", "muted", "No preferred order — routing picks by your sort goal.", pools),
        h("p", { class: "ecco-hint", text: "Preferred providers aim to be tried first, but they never override the allowed list." })
      ], {
        id: orderId,
        open: sectionState(orderId, false),
        onToggle: (open) => setSectionState(orderId, open)
      })
    ], {
      hint: `${allowed.length} allowed · ${excluded.length} excluded`,
      id: routingId,
      open: sectionState(routingId, false),
      onToggle: (open) => setSectionState(routingId, open)
    });
  }
  function renderSamplers(connection) {
    const samplers = samplersFor(config, connection.id);
    const set = (patch) => setSamplers(connection.id, { ...samplers, ...patch });
    const excludedProviders = config.samplerExcludedProviders ?? [];
    const excluded = excludedProviders.some((entry) => entry.toLowerCase() === connection.provider.toLowerCase());
    if (excluded) {
      const excludedId = `samplers:${connection.id}`;
      return section("Samplers", [
        h("p", { class: "ecco-warn", text: `${connection.provider} publishes fixed sampler constraints, so per-connection samplers are not applied to it. Its preset keeps control.` }),
        h("p", { class: "ecco-hint", text: `Excluded providers: ${excludedProviders.join(", ") || "none"}. Adjust this list under Tuning.` })
      ], {
        hint: "provider excluded",
        id: excludedId,
        open: sectionState(excludedId, false),
        onToggle: (open) => setSectionState(excludedId, open)
      });
    }
    const body = [
      toggleRow("Use these samplers for this connection", samplers.enabled, (next) => set({ enabled: next }), "On: these values override the preset at generation time. Off: the preset stays in charge."),
      h("div", { class: "ecco-grid" }, numberField("Max response", samplers.maxTokens, (v) => set({ maxTokens: v }), { min: 1, max: 1e6, step: 1, suffix: "tok" }), numberField("Context size", samplers.contextSize, (v) => set({ contextSize: v }), { min: 1024, max: 4194304, step: 1024, suffix: "tok" }), numberField("Temperature", samplers.temperature, (v) => set({ temperature: v }), { min: 0, max: 2, step: 0.01 }), numberField("Top P", samplers.topP, (v) => set({ topP: v }), { min: 0, max: 1, step: 0.01 }), numberField("Top K", samplers.topK, (v) => set({ topK: v }), { min: 0, max: 1000, step: 1 }), numberField("Min P", samplers.minP, (v) => set({ minP: v }), { min: 0, max: 1, step: 0.01 }), numberField("Freq penalty", samplers.frequencyPenalty, (v) => set({ frequencyPenalty: v }), { min: 0, max: 2, step: 0.01 }), numberField("Pres penalty", samplers.presencePenalty, (v) => set({ presencePenalty: v }), { min: 0, max: 2, step: 0.01 }), numberField("Rep penalty", samplers.repetitionPenalty, (v) => set({ repetitionPenalty: v }), { min: 0, max: 2, step: 0.01 })),
      toggleRow("Stream response", samplers.streaming !== false, (next) => set({ streaming: next })),
      h("div", { class: "ecco-inline" }, button("Copy from preset", () => {
        setSamplers(connection.id, { ...DEFAULT_SAMPLERS, enabled: false });
      }, { variant: "small", title: "Stop overriding and let the preset decide" }), h("span", { class: "ecco-hint", text: "Empty fields keep the preset value." }))
    ];
    const active = samplers.enabled;
    const samplersId = `samplers:${connection.id}`;
    return section("Samplers", body, {
      hint: active ? "overriding preset" : "preset decides",
      id: samplersId,
      open: sectionState(samplersId, config.ui.showSamplers),
      onToggle: (open) => setSectionState(samplersId, open)
    });
  }
  function renderReasoning(connection) {
    const settings = reasoningSettings(connection);
    const effort = String(settings.reasoningEffort ?? "auto");
    const options = REASONING_EFFORTS.map((value) => ({ value, label: value === "auto" ? "Auto" : value }));
    if (!options.some((option) => option.value === effort))
      options.push({ value: effort, label: effort });
    return section("Reasoning", [
      toggleRow("API reasoning", settings.apiReasoning === true, (next) => setReasoning(connection, { apiReasoning: next }), "Sends provider-native thinking parameters. Off strips every reasoning field."),
      h("div", { class: "ecco-grid" }, selectField("Effort", effort, options, (next) => setReasoning(connection, { reasoningEffort: next }))),
      h("p", { class: "ecco-hint", text: "Bound to this connection — the Reasoning tab edits the preset, this edits the connection." })
    ], {
      hint: `${settings.apiReasoning ? "on" : "off"} · ${effort}`,
      id: `reasoning:${connection.id}`,
      open: sectionState(`reasoning:${connection.id}`, false),
      onToggle: (open) => setSectionState(`reasoning:${connection.id}`, open)
    });
  }
  function setLibrary(items) {
    patchConfig({ prompts: items });
  }
  function updateLibraryItem(index, patch) {
    setLibrary(config.prompts.map((item, position) => position === index ? { ...item, ...patch } : item));
  }
  function removeLibraryItem(index) {
    setLibrary(config.prompts.filter((_, position) => position !== index));
  }
  function addLibraryItem() {
    if (config.prompts.length >= MAX_PROMPT_ITEMS)
      return;
    const id = ctx.uuid?.v4 ? ctx.uuid.v4() : `prompt-${Date.now().toString(36)}`;
    setLibrary([...config.prompts, {
      id,
      label: "",
      text: "",
      position: "tail",
      role: "system",
      depth: 0,
      enabled: true
    }]);
  }
  function usageCount(promptId) {
    let count = 0;
    for (const state of Object.values(config.connections)) {
      if (state.prompts?.active?.includes(promptId))
        count += 1;
    }
    return count;
  }
  function renderLibraryItem(item, index) {
    const patch = (next) => updateLibraryItem(index, next);
    const used = usageCount(item.id);
    return h("div", { class: "ecco-prompt" }, h("div", { class: "ecco-prompt-head" }, h("input", {
      class: "ecco-input",
      type: "text",
      value: item.label,
      placeholder: "Label",
      "aria-label": "Prompt label",
      onChange: (event) => patch({ label: event.target.value })
    }), button(item.enabled ? "On" : "Off", () => patch({ enabled: !item.enabled }), {
      variant: "small",
      active: item.enabled,
      width: 40,
      title: item.enabled ? "Shown in every model picker" : "Hidden from model pickers"
    }), button("✕", () => removeLibraryItem(index), {
      variant: "small",
      width: 28,
      ariaLabel: "Remove this prompt",
      title: used ? `Used by ${used} connection${used === 1 ? "" : "s"}` : "Remove this prompt"
    })), textArea(item.text, (next) => patch({ text: next }), {
      rows: 3,
      placeholder: "Prompt text — {{model}}, {{provider}}, {{connection}}, {{generationType}}",
      ariaLabel: item.label || `Prompt ${index + 1}`
    }), h("div", { class: "ecco-prompt-meta" }, selectField("Where", item.position, ["head", "tail", "depth"].map((value) => ({
      value,
      label: POSITION_LABELS[value]
    })), (next) => patch({ position: next })), selectField("Role", item.role, ["system", "user", "assistant"].map((value) => ({
      value,
      label: value
    })), (next) => patch({ role: next })), item.position === "depth" ? numberField("Depth", item.depth, (next) => patch({ depth: next ?? 0 }), { min: 0, max: 200, step: 1, width: "64px" }) : null, used ? badge(`${used} conn`, "accent") : null));
  }
  function renderLibrary() {
    const items = config.prompts;
    const body = [];
    if (!items.length) {
      body.push(h("p", { class: "ecco-hint", text: "No prompts yet." }));
    } else {
      for (let index = 0;index < items.length; index += 1) {
        body.push(renderLibraryItem(items[index], index));
      }
    }
    body.push(h("div", { class: "ecco-inline" }, button("Add prompt", addLibraryItem, {
      variant: "small",
      disabled: items.length >= MAX_PROMPT_ITEMS,
      title: items.length >= MAX_PROMPT_ITEMS ? `Limit is ${MAX_PROMPT_ITEMS} prompts` : "Add a prompt to the library"
    }), h("span", { class: "ecco-hint", text: `${items.filter((item) => item.enabled).length} available` })));
    return section("Prompt library", body, {
      hint: `${items.length} prompt${items.length === 1 ? "" : "s"}`,
      id: "prompt-library",
      open: sectionState("prompt-library", config.ui.showPrompts),
      onToggle: (open) => setSectionState("prompt-library", open)
    });
  }
  function setSelection(connectionId, selection) {
    patchConfig({
      connections: {
        ...config.connections,
        [connectionId]: {
          ...config.connections[connectionId] ?? { ignoredPromos: {} },
          prompts: selection
        }
      }
    });
  }
  function toggleSelection(connectionId, selection, promptId) {
    const active = selection.active.includes(promptId) ? selection.active.filter((id) => id !== promptId) : [...selection.active, promptId];
    setSelection(connectionId, { enabled: active.length ? true : selection.enabled, active });
  }
  function renderPrompts(connection) {
    const selection = config.connections[connection.id]?.prompts ?? DEFAULT_SELECTION;
    const library = config.prompts;
    const used = library.filter((item) => selection.active.includes(item.id));
    const sending = used.filter((item) => item.enabled && item.text.trim().length > 0);
    const sectionId = `prompts:${connection.id}`;
    const body = [
      toggleRow("Apply prompts to this connection", selection.enabled, (next) => setSelection(connection.id, { ...selection, enabled: next }))
    ];
    if (!library.length) {
      body.push(h("p", { class: "ecco-hint", text: "The prompt library is empty. Add a prompt in the library above." }));
    } else {
      const rows = library.map((item) => {
        const checked = selection.active.includes(item.id);
        const input = h("input", { type: "checkbox", checked });
        input.addEventListener("change", () => toggleSelection(connection.id, selection, item.id));
        const unusable = !item.enabled || !item.text.trim().length;
        return h("label", { class: `ecco-toggle ${unusable ? "ecco-prompt-unusable" : ""}` }, input, h("span", { class: "ecco-toggle-body" }, h("span", { class: "ecco-toggle-label" }, ...item.label ? [item.label] : [h("em", { text: "untitled" })], item.position !== "tail" ? badge(item.position, "muted") : null, item.role !== "system" ? badge(item.role, "muted") : null, !item.enabled ? badge("off", "warn") : null, item.enabled && !item.text.trim().length ? badge("empty", "warn") : null)));
      });
      body.push(h("div", { class: "ecco-chips" }, ...rows));
    }
    let hint = "off";
    if (selection.enabled) {
      if (sending.length)
        hint = `${sending.length} sent`;
      else if (used.length)
        hint = "selected, no text";
      else
        hint = "none ticked";
    }
    return section("Prompts", body, {
      hint,
      id: sectionId,
      open: sectionState(sectionId, config.ui.showPrompts),
      onToggle: (open) => setSectionState(sectionId, open)
    });
  }
  function renderTuning() {
    const usage = config.usage ?? DEFAULT_USAGE;
    const setUsage = (patch) => patchConfig({ usage: { ...usage, ...patch } });
    const setMult = (bucket, value) => patchConfig({
      rankConfig: {
        ...config.rankConfig,
        precisionMultipliers: { ...config.rankConfig.precisionMultipliers, [bucket]: value ?? 1 }
      }
    });
    const guard = [
      h("div", { class: "ecco-field" }, h("span", { class: "ecco-field-label", text: "Parser guard" }), toggleRow("Enforce parser on every connection", config.reasoningGuard !== false, (next) => {
        patchConfig({ reasoningGuard: next });
        if (next)
          runReasoningGuard();
      }, "Gives a connection without a reasoning binding one copied from your unbound preference, with autoParse forced on. Repairs delimiters that resolve to nothing. Leaves valid custom tags alone."), h("div", { class: "ecco-inline" }, button("Apply now", () => {
        runReasoningGuard(true);
      }, { variant: "small" }), h("span", { class: "ecco-saved", text: guardResult ?? "runs automatically on load" }))),
      h("div", { class: "ecco-field" }, h("span", { class: "ecco-field-label", text: "Picker cleanup" }), toggleRow("Hide LumiBooks in lorebook pickers", config.hideLumibooksInPickers !== false, (next) => patchConfig({ hideLumibooksInPickers: next }), 'Hides auto-generated LumiBooks books from the multi-select "Add" lorebook pickers. The books stay visible and editable in the world book panel and the single book selector.'), toggleRow('Collapse "Recently Used" in the connection picker', config.collapseRecentConnections !== false, (next) => patchConfig({ collapseRecentConnections: next }), "Starts the connection picker with Recently Used folded. Click its header to expand it again; the collapsed state lasts until the picker closes."))
    ];
    const tuning = section("Session shape & ranking", [
      ...guard,
      h("p", { class: "ecco-hint", text: "Costs below are one session at this shape. Change it to match how you actually chat." }),
      h("div", { class: "ecco-grid" }, numberField("IDR per USD", config.idrRate, (v) => v && patchConfig({ idrRate: v }), { min: 1, max: 1e6, step: 100, suffix: "Rp" }), numberField("Input min", usage.inputMin, (v) => setUsage({ inputMin: v ?? 0 }), { min: 0, max: 1e7, step: 500, suffix: "tok" }), numberField("Input typical", usage.inputTyp, (v) => setUsage({ inputTyp: v ?? 0 }), { min: 0, max: 1e7, step: 500, suffix: "tok" }), numberField("Input max", usage.inputMax, (v) => setUsage({ inputMax: v ?? 0 }), { min: 0, max: 1e7, step: 500, suffix: "tok" }), numberField("Output typical", usage.outputTyp, (v) => setUsage({ outputTyp: v ?? 0 }), { min: 0, max: 1e6, step: 50, suffix: "tok" }), numberField("Output max", usage.outputMax, (v) => setUsage({ outputMax: v ?? 0 }), { min: 0, max: 1e6, step: 50, suffix: "tok" }), numberField("Cache hit rate", Math.round((usage.cacheHitRate ?? 0) * 100), (v) => setUsage({ cacheHitRate: Math.min(1, Math.max(0, (v ?? 0) / 100)) }), { min: 0, max: 100, step: 1, suffix: "%" }), numberField("Speed weight", config.rankConfig.tpsCompetenceWeight, (v) => patchConfig({
        rankConfig: { ...config.rankConfig, tpsCompetenceWeight: Math.min(1, Math.max(0, v ?? 0)) }
      }), { min: 0, max: 1, step: 0.05 })),
      h("div", { class: "ecco-grid" }, ...Object.keys(config.rankConfig.precisionMultipliers).map((bucket) => numberField(bucket, config.rankConfig.precisionMultipliers[bucket], (v) => setMult(bucket, v), { min: 0, max: 2, step: 0.01 }))),
      h("div", { class: "ecco-field" }, h("span", { class: "ecco-field-label", text: "Sampler-excluded providers" }), h("div", { class: "ecco-chips" }, ...(config.samplerExcludedProviders ?? []).map((provider) => chip(provider, {
        tone: "warn",
        title: "These connections keep their preset samplers",
        onRemove: () => patchConfig({
          samplerExcludedProviders: (config.samplerExcludedProviders ?? []).filter((entry) => entry !== provider)
        })
      })), (() => {
        const input = h("input", {
          class: "ecco-input",
          type: "text",
          placeholder: "+ provider id",
          style: "width:110px;padding:2px 6px;font-size:10.5px"
        });
        const commit = () => {
          const value = input.value.trim().toLowerCase();
          if (!value)
            return;
          if ((config.samplerExcludedProviders ?? []).includes(value)) {
            input.value = "";
            return;
          }
          patchConfig({ samplerExcludedProviders: [...config.samplerExcludedProviders ?? [], value] });
          input.value = "";
        };
        input.addEventListener("change", commit);
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
        });
        return input;
      })()), h("p", { class: "ecco-hint", text: "Sampler overrides are skipped for these providers so their fixed constraints cannot be violated." })),
      h("div", { class: "ecco-inline" }, button("Reset session shape", () => patchConfig({
        usage: { ...DEFAULT_USAGE },
        idrRate: DEFAULT_IDR_RATE,
        rankConfig: { ...DEFAULT_RANK_CONFIG, precisionMultipliers: { ...DEFAULT_RANK_CONFIG.precisionMultipliers } }
      }), { variant: "small" }), h("span", { class: "ecco-saved", text: "saved automatically" }))
    ], {
      hint: `Rp ${config.idrRate.toLocaleString("id-ID")}/USD`,
      id: "tuning",
      open: sectionState("tuning", config.ui.showTuning),
      onToggle: (open) => setSectionState("tuning", open)
    });
    return tuning;
  }
  function renderCard(connection) {
    const isActive = connection.id === activeProfileId;
    const isOpen = expanded.has(connection.id);
    const entry = discovery.get(connection.id);
    const ranked = rankedCache.get(connection.id) ?? [];
    const allowed = allowedFor(connection);
    const average = allowedAverageCost(ranked);
    const rank = modelRankCache[connection.id] ?? -1;
    const alerts = alertsFor(connection);
    const isNano = connection.provider === "nanogpt";
    const nameInput = h("input", {
      class: "ecco-input",
      type: "text",
      value: connection.name,
      title: "Connection name — edits save on blur or Enter",
      style: "flex:1;min-width:80px;padding:2px 6px;font-size:11.5px"
    });
    const commitName = () => {
      const next = nameInput.value.trim();
      if (!next || next === connection.name) {
        nameInput.value = connection.name;
        return;
      }
      api(`/connections/${connection.id}`, {
        method: "PUT",
        body: JSON.stringify({ name: next })
      }).then((updated) => {
        const index = connections.findIndex((item) => item.id === connection.id);
        if (index >= 0)
          connections[index] = { ...connections[index], ...updated };
        render();
      }).catch((err) => {
        nameInput.value = connection.name;
        ctx.toast?.error?.(`Rename failed: ${err?.message ?? err}`);
      });
    };
    nameInput.addEventListener("blur", commitName);
    nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        nameInput.blur();
      }
      if (event.key === "Escape") {
        nameInput.value = connection.name;
        nameInput.blur();
      }
    });
    const meta = [
      h("span", { text: connection.provider }),
      connection.model ? h("span", { text: `· ${connection.model}` }) : null,
      isNano && config.ui.showRank && rank > 0 ? h("span", { class: "ecco-rank", text: `· #${rank} price` }) : null,
      average !== null ? h("span", { class: "ecco-cost", text: `· ${formatIdr(average, config.idrRate)}`, title: `Typical session · ${formatUsd(average)}` }) : null,
      alerts.length ? badge(`${alerts.length} alert${alerts.length > 1 ? "s" : ""}`, "warn") : null,
      entry?.status === "loading" ? h("span", { class: "ecco-sub", text: "· loading…" }) : null,
      entry?.status === "error" ? h("span", { class: "ecco-error", text: "· provider error" }) : null
    ];
    const head = h("div", {
      class: "ecco-row",
      onClick: (event) => {
        const target = event.target;
        if (target.closest("input,button,select"))
          return;
        if (expanded.has(connection.id))
          expanded.delete(connection.id);
        else
          expanded.add(connection.id);
        render();
      }
    }, h("span", { class: "ecco-dot" }), h("span", { class: "ecco-row-main" }, isOpen ? nameInput : h("span", { class: "ecco-name", text: connection.name }), h("span", { class: "ecco-meta" }, ...meta)), button(isActive ? "Active" : "Set active", () => setActive(connection), {
      variant: "small",
      disabled: isActive,
      title: isActive ? "Already the active connection" : "Make this the active connection"
    }), h("span", { class: "ecco-chevron", text: isOpen ? "▾" : "▸" }));
    const card = h("div", { class: `ecco-card ${isActive ? "ecco-active" : ""}` }, head);
    if (!isOpen)
      return card;
    const detail = [];
    if (isNano) {
      const alertsBlock = renderAlerts(connection);
      if (alertsBlock)
        detail.push(alertsBlock);
      const tableId = `table:${connection.id}`;
      detail.push(section("Provider table", [
        renderProviderTable(connection)
      ], {
        hint: `${(rankedCache.get(connection.id) ?? []).filter((row) => row.available !== false).length} available`,
        id: tableId,
        open: sectionState(tableId, config.ui.showProviderTable),
        onToggle: (open) => setSectionState(tableId, open)
      }));
      detail.push(renderRouting(connection));
      requestSpeeds(connection);
    } else {
      detail.push(h("p", { class: "ecco-hint", text: "Provider ranking is available for NanoGPT connections only." }));
    }
    detail.push(renderReasoning(connection));
    detail.push(renderPrompts(connection));
    detail.push(renderSamplers(connection));
    detail.push(h("div", { class: "ecco-inline" }, isNano ? button("Refresh this model", () => {
      refreshConnection(connection);
    }, { variant: "small" }) : null, button("Edit in Connections", () => openConnectionsTab(), { variant: "small", title: "Open the native Connections drawer for keys and provider-specific fields" })));
    card.append(h("div", { class: "ecco-detail" }, ...detail));
    return card;
  }
  function setActive(connection) {
    try {
      if (ctx.connections?.setActiveAcknowledged) {
        ctx.connections.setActiveAcknowledged(connection.id, "user_selection").then(() => {
          activeProfileId = connection.id;
          render();
        }).catch((err) => ctx.toast?.error?.(`Could not switch: ${err?.message ?? err}`));
        return;
      }
      ctx.connections?.setActive?.(connection.id);
      activeProfileId = connection.id;
      render();
    } catch (err) {
      ctx.toast?.error?.(`Could not switch: ${err?.message ?? err}`);
    }
  }
  function openConnectionsTab() {
    try {
      ctx.toast?.info?.("Connection keys and provider fields live in the Connections drawer.", { title: "Ecco" });
    } catch {}
  }
  let listHost = null;
  function filteredConnections() {
    const query = search.trim().toLowerCase();
    let list = connections;
    if (query) {
      list = list.filter((connection) => {
        const entry = discovery.get(connection.id);
        const providers = (entry?.data?.providers ?? []).map((row) => `${row.provider} ${row.displayName ?? ""}`);
        return [
          connection.name,
          connection.provider,
          connection.model,
          ...providers
        ].join(" ").toLowerCase().includes(query);
      });
    }
    const ui = config.ui;
    if (ui.sortBy === "rank") {
      return [...list].sort((a, b) => {
        const ra = modelRankCache[a.id] ?? Number.POSITIVE_INFINITY;
        const rb = modelRankCache[b.id] ?? Number.POSITIVE_INFINITY;
        if (ra !== rb)
          return ra - rb;
        return a.name.localeCompare(b.name);
      });
    }
    if (ui.sortBy === "in" || ui.sortBy === "out" || ui.sortBy === "session") {
      return [...list].sort((a, b) => {
        const ca = allowedAverageCost(rankedCache.get(a.id) ?? []) ?? Number.POSITIVE_INFINITY;
        const cb = allowedAverageCost(rankedCache.get(b.id) ?? []) ?? Number.POSITIVE_INFINITY;
        return ca - cb;
      });
    }
    if (ui.sortBy === "speed") {
      return [...list].sort((a, b) => {
        const ta = Math.max(0, ...(rankedCache.get(a.id) ?? []).map((row) => row.tps ?? 0));
        const tb = Math.max(0, ...(rankedCache.get(b.id) ?? []).map((row) => row.tps ?? 0));
        return tb - ta;
      });
    }
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }
  function renderList() {
    if (!listHost)
      return;
    clear(listHost);
    if (loadingConnections) {
      listHost.append(h("div", { class: "ecco-empty", text: "Loading connections…" }));
      return;
    }
    if (lastError) {
      listHost.append(h("div", { class: "ecco-error", text: lastError }));
      listHost.append(button("Retry", () => void loadConnections(), { variant: "small" }));
      return;
    }
    if (!connections.length) {
      listHost.append(h("div", { class: "ecco-empty", text: "No connections yet. Create one in the Connections drawer." }));
      return;
    }
    const list = filteredConnections();
    if (!list.length) {
      listHost.append(h("div", { class: "ecco-empty", text: "No connection matches that filter." }));
      return;
    }
    const wrapper = h("div", { class: "ecco-list" });
    for (const connection of list)
      wrapper.append(renderCard(connection));
    listHost.append(wrapper);
  }
  let tuningHost = null;
  let libraryHost = null;
  let searchInput = null;
  function renderShell() {
    clear(root);
    append(root, [
      h("div", { class: "ecco-inline" }, h("div", { class: "ecco-row-main" }, h("span", { class: "ecco-title", text: "Ecco" }), h("span", { class: "ecco-sub", text: "connection ranks · allowed providers · samplers · reasoning · prompts" })), button("Tuning", () => patchConfig({ ui: { ...config.ui, showTuning: !config.ui.showTuning } }), {
        variant: "small",
        title: "Session shape, IDR rate, ranking weights"
      })),
      renderToolbar(),
      (() => {
        libraryHost = h("div", { class: "ecco-library-host" });
        return libraryHost;
      })(),
      (() => {
        tuningHost = h("div", { class: "ecco-tuning-host" });
        return tuningHost;
      })(),
      (() => {
        listHost = h("div", { class: "ecco-list-host" });
        return listHost;
      })()
    ]);
  }
  function render() {
    if (!panelBuilt)
      return;
    if (!root.firstChild)
      renderShell();
    if (searchInput && searchInput.value !== search)
      searchInput.value = search;
    if (rankButton) {
      const label = config.ui.showRank ? "Rank on" : "Rank off";
      if (rankButton.textContent !== label)
        rankButton.textContent = label;
      rankButton.classList.toggle("ecco-on", config.ui.showRank);
    }
    if (libraryHost) {
      clear(libraryHost);
      libraryHost.append(renderLibrary());
    }
    if (tuningHost) {
      clear(tuningHost);
      tuningHost.append(renderTuning());
    }
    renderList();
  }
  ctx.sendToBackend({ type: "ecco:get" });
  loadConnections();
  function ensurePanelBuilt() {
    if (panelBuilt)
      return;
    panelBuilt = true;
    tab.root.append(root);
    renderShell();
    render();
    if (!connectionsLoaded) {
      if (!loadingConnections)
        loadConnections();
    } else {
      fillDiscoveries();
      maybeRunGuard();
    }
  }
  ensurePanelBuilt();
  let unsubscribeActive = null;
  try {
    const subscribe = ctx.connections?.subscribe;
    if (typeof subscribe === "function") {
      unsubscribeActive = subscribe.call(ctx.connections, () => {
        const before = activeProfileId;
        syncActiveFromHost();
        if (activeProfileId !== before)
          render();
      }) ?? null;
    }
  } catch {}
  let refreshTimer = setInterval(() => {
    if (document.visibilityState !== "visible")
      return;
    for (const entry of discovery.values())
      entry.status = "idle";
    fillDiscoveries();
  }, 60 * 60 * 1000);
  return {
    activate: () => {
      try {
        tab.activate?.();
      } catch {}
      ensurePanelBuilt();
      syncActiveFromHost();
      render();
    },
    dispose: () => {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
      stopPresetFollow();
      try {
        unsubscribeActive?.();
      } catch {}
      unsubscribeActive = null;
      unsubscribeBackend?.();
      pickerCleanup.dispose();
      for (const dispose of tagInterceptorDisposers.splice(0)) {
        try {
          dispose();
        } catch {}
      }
      tab.destroy?.();
    }
  };
}

// src/frontend.ts
function setup(ctx) {
  const ecco = setupEcco(ctx);
  const unsubscribe = ctx.onBackendMessage((payload) => {
    if (payload?.type === "ecco:activate-tab")
      ecco.activate();
  });
  return () => {
    try {
      unsubscribe?.();
    } catch {}
    ecco.dispose();
  };
}
export {
  setup
};
