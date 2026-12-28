// @bun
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

// src/ecco-prompts.ts
var DEFAULT_SELECTION = { enabled: false, active: [] };
var MAX_PROMPT_ITEMS = 40;
var MAX_PROMPT_TEXT = 20000;
var MAX_LABEL = 80;
var MAX_DEPTH = 200;
var MAX_ID = 64;
var POSITIONS = ["head", "tail", "depth"];
var ROLES = ["system", "user", "assistant"];
function substitutePromptText(text, vars) {
  if (!text.includes("{{"))
    return text;
  return text.replace(/\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g, (match, rawKey) => {
    const key = rawKey.toLowerCase();
    if (key === "model")
      return vars.model ?? match;
    if (key === "provider")
      return vars.provider ?? match;
    if (key === "connection")
      return vars.connection ?? match;
    if (key === "generationtype")
      return vars.generationType ?? match;
    return match;
  });
}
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
function resolvePrompts(library, selection) {
  if (!selection?.enabled)
    return [];
  const wanted = new Set(selection.active);
  return library.filter((item) => item.enabled && wanted.has(item.id) && item.text.trim().length > 0);
}
function chatHistoryIndices(messages) {
  const indices = [];
  for (let index = 0;index < messages.length; index += 1) {
    const message = messages[index];
    if (message && typeof message === "object" && message.__isChatHistory)
      indices.push(index);
  }
  return indices;
}
function depthInsertionIndex(messages, depth, history = chatHistoryIndices(messages)) {
  if (!history.length)
    return messages.length;
  const offset = Math.max(0, Math.floor(depth));
  if (offset === 0)
    return history[history.length - 1] + 1;
  const target = history.length - offset;
  if (target < 0)
    return history[0];
  return history[target];
}
function applyPromptDeltas(messages, items, vars = {}) {
  const active = items.filter((item) => item.enabled && item.text.trim().length > 0);
  if (!active.length)
    return { messages, breakdown: [] };
  const history = chatHistoryIndices(messages);
  const ordered = [
    ...active.filter((item) => item.position === "head"),
    ...active.filter((item) => item.position === "depth"),
    ...active.filter((item) => item.position === "tail")
  ];
  const buckets = new Map;
  for (const item of ordered) {
    const index = item.position === "head" ? 0 : item.position === "tail" ? messages.length : depthInsertionIndex(messages, item.depth, history);
    const bucket = buckets.get(index);
    if (bucket)
      bucket.push(item);
    else
      buckets.set(index, [item]);
  }
  const out = [];
  const breakdown = [];
  for (let index = 0;index <= messages.length; index += 1) {
    const bucket = buckets.get(index);
    if (bucket) {
      for (const item of bucket) {
        breakdown.push({
          messageIndex: out.length,
          name: item.label || "Prompt delta"
        });
        out.push({ role: item.role, content: substitutePromptText(item.text, vars) });
      }
    }
    if (index < messages.length)
      out.push(messages[index]);
  }
  return { messages: out, breakdown };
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
function pruneIgnored(config, now = Date.now()) {
  let changed = false;
  const connections = {};
  for (const [id, state] of Object.entries(config.connections)) {
    const kept = {};
    for (const [provider, until] of Object.entries(state.ignoredPromos ?? {})) {
      if (until > now)
        kept[provider] = until;
      else
        changed = true;
    }
    connections[id] = { ...state, prompts: state.prompts ?? DEFAULT_SELECTION, ignoredPromos: kept };
  }
  return changed ? { ...config, connections } : config;
}
function samplersFor(config, connectionId) {
  if (!connectionId)
    return DEFAULT_SAMPLERS;
  return config.connections[connectionId]?.samplers ?? DEFAULT_SAMPLERS;
}
function promptsFor(config, connectionId) {
  if (!connectionId)
    return [];
  return resolvePrompts(config.prompts ?? [], config.connections[connectionId]?.prompts);
}
function isSamplerExcluded(config, provider) {
  if (!provider)
    return false;
  const normalized = provider.trim().toLowerCase();
  return (config.samplerExcludedProviders ?? DEFAULT_SAMPLER_EXCLUDED_PROVIDERS).some((entry) => entry.toLowerCase() === normalized);
}
function samplerParameters(samplers) {
  if (!samplers.enabled)
    return {};
  const params = {};
  const set = (key, apiKey) => {
    const value = samplers[key];
    if (typeof value === "number" && Number.isFinite(value))
      params[apiKey] = value;
  };
  set("maxTokens", "max_tokens");
  set("contextSize", "max_context_length");
  set("temperature", "temperature");
  set("topP", "top_p");
  set("minP", "min_p");
  set("topK", "top_k");
  set("frequencyPenalty", "frequency_penalty");
  set("presencePenalty", "presence_penalty");
  set("repetitionPenalty", "repetition_penalty");
  if (samplers.streaming === false)
    params._streaming = false;
  return params;
}

// src/ecco-backend.ts
var CONFIG_PATH = "ecco.json";
function log(spindle2, message) {
  try {
    spindle2.log?.info?.(`[ecco] ${message}`);
  } catch {
    try {
      console.log(`[ecco] ${message}`);
    } catch {}
  }
}
function installEccoBackend(spindle2) {
  let config = defaultConfig();
  let loaded = false;
  let saveTimer = null;
  async function loadConfig() {
    try {
      const raw = await spindle2.storage.getJson(CONFIG_PATH, { fallback: null });
      config = pruneIgnored(normalizeConfig(raw));
    } catch (err) {
      if (!loaded) {
        log(spindle2, `config load failed: ${err?.message ?? err}`);
        config = defaultConfig();
      }
    }
    loaded = true;
    return config;
  }
  function scheduleSave() {
    if (saveTimer)
      clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persist();
    }, 400);
  }
  async function persist() {
    try {
      await spindle2.storage.setJson(CONFIG_PATH, config, { indent: 2 });
    } catch (err) {
      log(spindle2, `config save failed: ${err?.message ?? err}`);
      try {
        spindle2.toast?.error?.(`Ecco settings could not be saved: ${err?.message ?? err}`);
      } catch {}
    }
  }
  function broadcast() {
    try {
      spindle2.sendToFrontend({ type: "ecco:config", config });
    } catch {}
  }
  function applyPatch(patch) {
    const safe = patch && typeof patch === "object" ? patch : {};
    const next = normalizeConfig({
      ...config,
      ...safe,
      usage: { ...config.usage, ...safe.usage ?? {} },
      rankConfig: {
        ...config.rankConfig,
        ...safe.rankConfig ?? {},
        precisionMultipliers: {
          ...config.rankConfig.precisionMultipliers,
          ...safe.rankConfig?.precisionMultipliers ?? {}
        }
      },
      ui: { ...config.ui, ...safe.ui ?? {} },
      connections: Object.hasOwn(safe, "connections") ? { ...config.connections, ...safe.connections ?? {} } : config.connections
    });
    config = pruneIgnored(next);
    scheduleSave();
    return config;
  }
  async function overridesFor(connectionId, provider) {
    await loadConfig();
    if (isSamplerExcluded(config, provider))
      return null;
    const samplers = samplersFor(config, connectionId);
    if (!samplers.enabled)
      return null;
    const params = samplerParameters(samplers);
    return Object.keys(params).length ? params : null;
  }
  async function promptDeltaFor(messages, connectionId, descriptor, generationType) {
    await loadConfig();
    const items = promptsFor(config, connectionId);
    if (!items.length)
      return null;
    const result = applyPromptDeltas(messages, items, {
      model: descriptor?.model ?? null,
      provider: descriptor?.provider ?? null,
      connection: descriptor?.connectionName ?? null,
      generationType: generationType ?? null
    });
    return result.breakdown.length ? result : null;
  }
  let interceptorDisposer = null;
  try {
    interceptorDisposer = spindle2.registerInterceptor(async (messages, context) => {
      const descriptor = context?.mainDispatch?.descriptor;
      const connectionId = descriptor?.connectionId ?? context?.connectionId ?? null;
      const delta = await promptDeltaFor(messages, connectionId, descriptor, context?.generationType);
      const samplers = await overridesFor(connectionId, descriptor?.provider ?? context?.provider ?? null);
      if (!delta && !samplers)
        return messages;
      const result = {
        messages: delta ? delta.messages : messages
      };
      if (delta)
        result.breakdown = delta.breakdown;
      if (samplers)
        result.parameters = samplers;
      return result;
    }, 120);
    log(spindle2, "sampler + prompt-delta interceptor registered");
  } catch (err) {
    log(spindle2, `interceptor registration failed: ${err?.message ?? err}`);
  }
  let tagCapabilityDisposer = null;
  try {
    tagCapabilityDisposer = spindle2.frontendCapabilities?.declare?.("message_tag_interceptor") ?? null;
  } catch (err) {
    log(spindle2, `tag interceptor capability failed: ${err?.message ?? err}`);
  }
  const speedCache = new Map;
  const SPEED_TTL_MS = 30 * 60 * 1000;
  function finiteOrNull(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  async function fetchSpeed(model) {
    const cached = speedCache.get(model);
    if (cached && Date.now() - cached.at < SPEED_TTL_MS)
      return cached.data;
    const failed = (error) => ({
      ok: false,
      autoTps: null,
      autoTtftMs: null,
      providers: [],
      error,
      fetchedAt: Date.now()
    });
    try {
      if (typeof spindle2.cors !== "function")
        return failed("cors proxy unavailable on this host");
      const url = `https://nano-gpt.com/api/models/${encodeURIComponent(model)}/providers`;
      const response = await spindle2.cors(url, { method: "GET", headers: { Accept: "application/json" } });
      if (!response || response.status !== 200 || typeof response.body !== "string") {
        return failed(`HTTP ${response?.status ?? "?"}`);
      }
      const parsed = JSON.parse(response.body);
      const rows = Array.isArray(parsed?.providers) ? parsed.providers : [];
      const data = {
        ok: rows.length > 0,
        autoTps: finiteOrNull(parsed?.autoTps),
        autoTtftMs: finiteOrNull(parsed?.autoTtftMs),
        providers: rows.map((row) => ({
          provider: String(row?.provider ?? ""),
          tps: finiteOrNull(row?.tps),
          ttftMs: finiteOrNull(row?.ttftMs)
        })).filter((row) => row.provider),
        fetchedAt: Date.now()
      };
      if (data.ok)
        speedCache.set(model, { at: Date.now(), data });
      return data;
    } catch (err) {
      return failed(err?.message ?? String(err));
    }
  }
  async function handleFrontendMessage(payload, userId) {
    if (!payload || typeof payload !== "object")
      return;
    switch (payload.type) {
      case "ecco:get": {
        const current = await loadConfig();
        spindle2.sendToFrontend({ type: "ecco:config", config: current }, userId);
        return;
      }
      case "ecco:patch": {
        await loadConfig();
        const current = applyPatch(payload.patch);
        broadcast();
        persist();
        spindle2.sendToFrontend({ type: "ecco:config", config: current }, userId);
        return;
      }
      case "ecco:speed": {
        const model = typeof payload.model === "string" ? payload.model.trim() : "";
        if (!model)
          return;
        const data = await fetchSpeed(model);
        spindle2.sendToFrontend({ type: "ecco:speed", connectionId: payload.connectionId ?? null, model, data }, userId);
        return;
      }
      case "ecco:hidden-books": {
        let hidden = [];
        let hiddenIds = [];
        try {
          const base = typeof payload.url === "string" && /^https?:\/\//i.test(payload.url) ? payload.url.replace(/\/+$/, "") : "http://127.0.0.1:8791";
          if (typeof spindle2.cors === "function") {
            const response = await spindle2.cors(`${base}/api/lorebooks`, {
              method: "GET",
              headers: { Accept: "application/json" }
            });
            if (response && response.status === 200 && typeof response.body === "string") {
              const parsed = JSON.parse(response.body);
              const list = Array.isArray(parsed?.hiddenBooks) ? parsed.hiddenBooks : [];
              hidden = list.map((book) => typeof book?.name === "string" ? book.name : "").filter((name) => name.length > 0);
              hiddenIds = list.map((book) => typeof book?.id === "string" ? book.id : "").filter((id) => id.length > 0);
            }
          }
        } catch {}
        spindle2.sendToFrontend({ type: "ecco:hidden-books", requestId: payload.requestId ?? null, hidden, hiddenIds }, userId);
        return;
      }
      case "ecco:reset": {
        config = defaultConfig();
        scheduleSave();
        broadcast();
        persist();
        spindle2.sendToFrontend({ type: "ecco:config", config }, userId);
        return;
      }
      default:
        return;
    }
  }
  let frontendUnsub = null;
  try {
    frontendUnsub = spindle2.onFrontendMessage((payload, userId) => {
      handleFrontendMessage(payload, userId);
    });
  } catch (err) {
    log(spindle2, `frontend message binding failed: ${err?.message ?? err}`);
  }
  loadConfig();
  return {
    commands: [
      { id: "ecco.open", label: "Ecco \u2014 connection console", description: "Open the Ecco connection tab" }
    ],
    async invoke(commandId, api) {
      if (commandId !== "ecco.open")
        return false;
      try {
        api.sendToFrontend({ type: "ecco:activate-tab" });
        await api.ui.openDrawerTab("spindle:ecco:tab:ecco").catch(() => {
          return;
        });
      } catch (err) {
        log(api, `open tab failed: ${err?.message ?? err}`);
      }
      return true;
    },
    dispose() {
      try {
        interceptorDisposer?.();
      } catch {}
      try {
        tagCapabilityDisposer?.();
      } catch {}
      try {
        frontendUnsub?.();
      } catch {}
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
    }
  };
}

// src/backend.ts
var ecco = installEccoBackend(spindle);
spindle.commands.register(ecco.commands.map((entry) => ({
  id: entry.id,
  name: entry.label,
  description: entry.description
})));
spindle.commands.onInvoked(async (commandId) => {
  if (await ecco.invoke(commandId, spindle))
    return;
});
try {
  console.log("[ecco] backend loaded");
} catch {}
