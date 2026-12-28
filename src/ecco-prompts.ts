/**
 * Ecco — prompt library and per-connection selection.
 *
 * Two levels, deliberately split:
 *
 *  - The **library** (`config.prompts`) is authored once, in one place. A
 *    prompt is written, positioned and switched on there, and reused by any
 *    connection.
 *  - A **connection** only holds a selection: which library prompts it uses,
 *    plus one switch for the whole set. Models pick from the shelf; they do
 *    not each carry their own copy of the text.
 *
 * The reason is maintenance: fifteen connections with their own copy of the
 * same jailbreak is fifteen things to edit when you fix a typo, and they drift
 * silently.
 *
 * What a prompt IS, precisely: a small, explicitly positioned addition to the
 * message array that prompt assembly has ALREADY produced. Not a preset, and it
 * does not replace one. By the time an interceptor runs, preset blocks, the
 * character card, the persona, world info and chat history have been flattened
 * into one `LlmMessageDTO[]`; there is no preset structure left to override.
 * So the only honest things this can do are:
 *
 *   - PREPEND (position `head`) — strongest structural signal, but it breaks
 *     the provider's prefix cache on every request. Use sparingly.
 *   - APPEND (position `tail`) — after everything, including post-history
 *     instructions. Cheapest on cache, strongest recency. The sane default.
 *   - INSERT AT DEPTH (position `depth`) — between stored chat turns. Only
 *     possible because `__isChatHistory` marks real turns; without that flag
 *     this would be guesswork.
 *
 * What it deliberately cannot do: reorder or rewrite what the preset built. The
 * interceptor contract marks only `__isChatHistory` and `__isWorldInfoEntry`,
 * so a preset block, a character-card field and a persona paragraph are
 * indistinguishable — there is no `__fromPreset`. Adding at the edges and
 * editing what we can positively identify is the whole envelope.
 *
 * Macros do not run here. Assembly is finished, so `{{char}}` would reach the
 * model as literal braces. Instead a deliberately tiny substitution set is
 * supported — `{{model}}`, `{{provider}}`, `{{connection}}`,
 * `{{generationType}}` — every value of which comes from the dispatch
 * descriptor we already have. Anything else stays literal on purpose.
 */

export type PromptPosition = 'head' | 'tail' | 'depth'
export type PromptRole = 'system' | 'user' | 'assistant'

/** A prompt in the shared library. */
export interface PromptDelta {
  id: string
  /** Shown in Prompt Breakdown and in the per-connection picker. */
  label: string
  /** The text to inject. Empty items are kept (they are drafts) but not sent. */
  text: string
  position: PromptPosition
  role: PromptRole
  /** Only meaningful for `position: 'depth'`; 0 = just after the last turn. */
  depth: number
  /** Library-level switch: off means no connection can use it. */
  enabled: boolean
}

/** What one connection takes from the library. */
export interface ConnectionPromptSelection {
  /** Master switch for this connection's prompt set. */
  enabled: boolean
  /** Library prompt ids this connection uses, in library order. */
  active: string[]
}

export const DEFAULT_SELECTION: ConnectionPromptSelection = { enabled: false, active: [] }

/** A prompt block is a prompt, not a document. Cap both axes. */
export const MAX_PROMPT_ITEMS = 40
export const MAX_PROMPT_TEXT = 20_000
const MAX_LABEL = 80
const MAX_DEPTH = 200
const MAX_ID = 64

const POSITIONS: readonly PromptPosition[] = ['head', 'tail', 'depth']
const ROLES: readonly PromptRole[] = ['system', 'user', 'assistant']

export const POSITION_LABELS: Record<PromptPosition, string> = {
  head: 'Head (before everything)',
  tail: 'Tail (after everything)',
  depth: 'At depth (between turns)',
}

export interface PromptContextVars {
  model?: string | null
  provider?: string | null
  connection?: string | null
  generationType?: string | null
}

/** Values a prompt may interpolate. Everything else stays literal. */
export function substitutePromptText(text: string, vars: PromptContextVars): string {
  if (!text.includes('{{')) return text
  return text.replace(/\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.toLowerCase()
    if (key === 'model') return vars.model ?? match
    if (key === 'provider') return vars.provider ?? match
    if (key === 'connection') return vars.connection ?? match
    if (key === 'generationtype') return vars.generationType ?? match
    return match
  })
}

export function normalizePromptDelta(raw: unknown, index = 0): PromptDelta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const input = raw as Record<string, unknown>
  const position = POSITIONS.includes(input.position as PromptPosition)
    ? (input.position as PromptPosition)
    : 'tail'
  const role = ROLES.includes(input.role as PromptRole) ? (input.role as PromptRole) : 'system'
  const depthRaw = typeof input.depth === 'number' ? input.depth : Number(input.depth)
  const depth = Number.isFinite(depthRaw) ? Math.min(MAX_DEPTH, Math.max(0, Math.floor(depthRaw))) : 0
  const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim().slice(0, MAX_ID) : `prompt-${index}`
  return {
    id,
    label: typeof input.label === 'string' ? input.label.trim().slice(0, MAX_LABEL) : '',
    text: typeof input.text === 'string' ? input.text.slice(0, MAX_PROMPT_TEXT) : '',
    position,
    role,
    depth,
    enabled: input.enabled !== false,
  }
}

/**
 * Normalize the library.
 *
 * Items with no text are KEPT: adding a prompt creates an empty draft, and
 * dropping it on the next render would make the Add button appear to do
 * nothing. Ids are made unique because a selection refers to them by id, and a
 * duplicate id would silently make two prompts behave as one.
 */
export function normalizeLibrary(raw: unknown): PromptDelta[] {
  const itemsRaw = Array.isArray(raw) ? raw : []
  const items: PromptDelta[] = []
  const seen = new Set<string>()
  for (let index = 0; index < itemsRaw.length && items.length < MAX_PROMPT_ITEMS; index += 1) {
    const item = normalizePromptDelta(itemsRaw[index], index)
    if (!item) continue
    if (seen.has(item.id)) item.id = `${item.id}-${index}`
    seen.add(item.id)
    items.push(item)
  }
  return items
}

/** Normalize one connection's selection. Unknown ids are dropped later. */
export function normalizeSelection(raw: unknown): ConnectionPromptSelection {
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const activeRaw = Array.isArray(input.active) ? input.active : []
  const active: string[] = []
  const seen = new Set<string>()
  for (const value of activeRaw) {
    if (typeof value !== 'string') continue
    const id = value.trim().slice(0, MAX_ID)
    if (!id || seen.has(id)) continue
    seen.add(id)
    active.push(id)
  }
  return { enabled: input.enabled === true, active }
}

/**
 * The prompts a connection would actually send.
 *
 * Resolved here, in one place, so "what is enabled" has exactly one meaning:
 * library switch on, selected by the connection, and non-empty text.
 */
export function resolvePrompts(
  library: PromptDelta[],
  selection: ConnectionPromptSelection | null | undefined,
): PromptDelta[] {
  if (!selection?.enabled) return []
  const wanted = new Set(selection.active)
  return library.filter((item) => item.enabled && wanted.has(item.id) && item.text.trim().length > 0)
}

export interface PromptBreakdownEntry {
  messageIndex: number
  name: string
}

export interface PromptDeltaResult {
  messages: any[]
  breakdown: PromptBreakdownEntry[]
}

/** Indices of real stored chat turns, ascending. The only reliable anchor. */
function chatHistoryIndices(messages: any[]): number[] {
  const indices: number[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message && typeof message === 'object' && message.__isChatHistory) indices.push(index)
  }
  return indices
}

/**
 * Resolve a depth offset to an insertion index in the ORIGINAL array.
 *
 *   0 -> just after the last stored turn (before post-history instructions)
 *   1 -> before the last stored turn
 *   N -> before the Nth-from-last stored turn
 *
 * With no chat history there is no meaningful depth, so it falls back to the
 * tail rather than dropping the text silently.
 */
export function depthInsertionIndex(messages: any[], depth: number, history: number[] = chatHistoryIndices(messages)): number {
  if (!history.length) return messages.length
  const offset = Math.max(0, Math.floor(depth))
  if (offset === 0) return history[history.length - 1] + 1
  const target = history.length - offset
  if (target < 0) return history[0]
  return history[target]
}

/**
 * Apply the delta.
 *
 * Builds the result in one pass so every insertion index is computed against
 * the original array — repeated splices would shift each other's targets and
 * make the ordering depend on how many items happened to be selected.
 */
export function applyPromptDeltas(
  messages: any[],
  items: PromptDelta[],
  vars: PromptContextVars = {},
): PromptDeltaResult {
  const active = items.filter((item) => item.enabled && item.text.trim().length > 0)
  if (!active.length) return { messages, breakdown: [] }

  const history = chatHistoryIndices(messages)

  // Head first, then depth, then tail, so a depth item that resolves to index 0
  // still sits behind the head items instead of jumping in front of them.
  const ordered: PromptDelta[] = [
    ...active.filter((item) => item.position === 'head'),
    ...active.filter((item) => item.position === 'depth'),
    ...active.filter((item) => item.position === 'tail'),
  ]

  const buckets = new Map<number, PromptDelta[]>()
  for (const item of ordered) {
    const index = item.position === 'head'
      ? 0
      : item.position === 'tail'
        ? messages.length
        : depthInsertionIndex(messages, item.depth, history)
    const bucket = buckets.get(index)
    if (bucket) bucket.push(item)
    else buckets.set(index, [item])
  }

  const out: any[] = []
  const breakdown: PromptBreakdownEntry[] = []
  for (let index = 0; index <= messages.length; index += 1) {
    const bucket = buckets.get(index)
    if (bucket) {
      for (const item of bucket) {
        breakdown.push({
          messageIndex: out.length,
          name: item.label || 'Prompt delta',
        })
        out.push({ role: item.role, content: substitutePromptText(item.text, vars) })
      }
    }
    if (index < messages.length) out.push(messages[index])
  }

  return { messages: out, breakdown }
}
