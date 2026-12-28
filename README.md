# Ecco

A Spindle extension that lives in `data/extensions/ecco/`, not in the Lumiverse
source tree. That location is the whole point: the Operator update path does
`git stash -u` → `git reset --hard` → rebuild, and `data/` is gitignored, so
these changes survive every update. Nothing here patches core files.

## What it does

### Ecco (drawer tab, "Ecco")

A connection console that complements — never replaces — the native
Connections drawer. It shows what the native drawer does not:

- **Model price rank** per connection: the average typical-session cost across
  the connection's *allowed* providers, ranked against your other models.
- **Provider table** per NanoGPT model: per-1M input/output price in one
  `IN/OUT` cell, typical session cost in IDR, tokens/sec, TTFT, quantization,
  and live availability. Sortable, filterable, and collapsible. It also pins
  an **Auto** row above the providers: NanoGPT's default price and where it
  ranks against every provider, with one click to clear the model's routing
  overrides and go back to automatic routing.
  Rows are tinted by weight precision, greener for more bits: fp32 → fp16/bf16
  → fp8/int8 → fp6 → fp4/int4, neutral grey when unknown. The Quant column
  still spells the value, so the tint is redundant rather than the only signal.
- **Cost alerts**: a provider outside your allowed list that is cheaper than
  your allowed average, or that carries a promotional discount, is surfaced
  with one-click **Allow** and **Ignore today**.
- **Provider routing**: allowed (`only`), excluded (`ignore`), preferred
  (`order`), and the fallback switch. These are written to
  `metadata.nanogpt.model_overrides[<model>]`, so the host's own NanoGPT
  provider applies them — one source of truth that actually routes traffic.
- **Reasoning**, per connection: API-reasoning toggle and effort, edited here
  instead of bouncing to the Reasoning tab.
- **Parser guard** (Tuning, on by default): makes sure every connection
  carries a working reasoning binding. A connection without a binding would
  otherwise fall back to the user's unbound preference, whose `autoParse` can
  be off — the parser then silently stops extracting reasoning for that
  connection. The guard copies the unbound preference, forces `autoParse` on,
  and repairs delimiters that resolve to nothing (whitespace-only). It leaves
  valid custom tags and an explicit `autoParse: false` alone (SubQ's
  `<plan>` binding). It runs after the saved config and connection list load,
  and **Apply now** re-runs it.
- **Reasoning tag safety net**: the frontend registers `message_tag_interceptor`
  for `think`, `thinking`, `reasoning`, and `thought` with
  `removeFromMessage: true`. Anything the host parser did not extract is
  stripped from the rendered message body for every connection, whatever the
  active parser settings say. The backend declares the capability so the host
  knows the extension participates.
- **Samplers**, per connection: temperature, top-p, top-k, min-p, penalties,
  max tokens, context size, and streaming.
- **Prompt library** (one, in the panel header): written once, reused by any
  model. Each prompt has a label, a body, a position (head / tail / at depth), a
  role, and its own on switch. See "How prompts work" below — this is a delta,
  not a preset, and the distinction is the whole design.
- **Prompts**, per connection: a picker only. Tick which library prompts this
  model uses, and switch the set on. No text editing at this level, on purpose.
- **Tuning**: the IDR rate, the session token shape, the speed weight, and the
  quantization multipliers. All persisted.
- **Lorebook picker cleanup** (on by default): hides LumiBooks-generated
  lorebooks from the multi-select "Add" pickers (always-active and this-chat).
  Detection uses the same signals Proofsheet uses for its managed badge:
  `lumibooks_*` metadata, a "managed by LumiBooks" description, or the
  LumiBooks name prefix. It also hides the attached card lorebooks Proofsheet
  marks hidden: the backend reads Proofsheet's `/api/lorebooks`
  (`hiddenBooks`, default `http://127.0.0.1:8791`) and those names join the
  same filter. The same backend reply carries `hiddenIds` for the lorebook
  workspace, which matches by id as well as name. If Proofsheet is unreachable
  the LumiBooks rule still applies. The books still exist; the lorebook
  workspace lists included books and can reveal managed ones with **Show
  managed**. Mouse, keyboard arrows and Enter all skip hidden picker rows.
- **Connection picker cleanup** (on by default): the chat connection picker's
  "Recently Used" group starts collapsed; its header is a toggle that expands
  it for the life of the popup.

Every block can be collapsed. Hiding a block hides it; nothing was removed.

## How per-connection samplers work

This is the part worth understanding, because it is why samplers can live on a
connection at all.

Lumiverse assembles generation parameters, then lets Spindle interceptors
append to them, then applies request overrides:

```
preset parameters  <  interceptor parameters  <  request overrides
```

(`src/services/generate.service.ts`, the `parameters` merge.)

The extension registers one `generation_parameters` interceptor. It reads the
generating connection from `context.mainDispatch.descriptor.connectionId`, looks
up that connection's samplers, and returns only the fields you actually set:

```js
return { messages, parameters: { temperature: 0.7, max_tokens: 4096 } }
```

Consequences:

- A **preset keeps owning prompt structure**; the connection owns sampler
  values. Different models sharing a preset can now sample differently.
- **Only explicit values are sent.** A blank field leaves the preset's value
  untouched, because the merge is a spread, not a replacement.
- **The toggle is a real off-switch.** With samplers disabled the interceptor
  returns a bare array, which the host reads as "no parameter opinion".
- Unbound or non-LLM traffic is unaffected: no connection id or no config
  means no override.

## How prompts work

### Two levels, and why

The **library** owns the text; a **connection** only stores ids into it plus one
switch. The split is maintenance: fifteen connections carrying their own copy of
the same jailbreak is fifteen edits when a typo turns up, and the copies drift
silently. Editing a library prompt changes it for every model using it, in one
write.

Resolution has exactly one meaning, in `resolvePrompts`: library switch on **and**
ticked by the connection **and** non-empty text. Library order is preserved
regardless of tick order, so the prompt the author tested is the prompt that
ships.

### The mechanism

This is a **delta applied after prompt assembly**, not a preset and not a fourth
layer. That is a hard constraint of the host, not a stylistic choice: by the
time an interceptor runs, the preset's blocks, the character card, the persona,
world info and the chat history have already been flattened into one message
array. There is no preset object left to stack on top of.

```
preset blocks + character + persona + world info + history
        ↓  (prompt assembly — already finished)
   one flat LlmMessageDTO[]
        ↓  (Ecco's interceptor)
   + your prompt delta, at the position you chose
```

### Positions

| Position | Meaning | Cache cost |
|---|---|---|
| **Head** | Before the first preset block | Every request misses the prefix cache |
| **Tail** (default) | After everything, including post-history instructions | Cached prefix stays intact |
| **Depth N** | Between stored turns: `0` = after the last turn, `1` = before it, `N` = before the Nth-from-last | Cheap |

Tail is the default because provider prefix caching is prefix-based: prepending
invalidates the whole cached prefix and silently raises input cost. A
per-model prompt that saves 200 tokens but doubles input cost is a loss, and
Ecco is the one extension positioned to notice.

### What it deliberately cannot do

The interceptor contract marks only two kinds of message: `__isChatHistory`
(real stored turns) and `__isWorldInfoEntry` (standalone lore entries). A preset
block, a character-card field and a persona paragraph arrive
**indistinguishable** — there is no `__fromPreset`. So this feature can add at
the edges and anchor on real turns, but it cannot "override preset block X" and
it never reorders what the preset built. Anything else would produce prompt
changes nobody could explain later.

For a genuinely different *prompt structure* per model, bind a different preset
to the connection in core (`preset_id`). Ecco handles only what core cannot
express.

### Substitutions

Assembly is already finished, so general macros do **not** run here — a
`{{char}}` would reach the model as literal braces. Four values are substituted
from the dispatch descriptor:

`{{model}}` · `{{provider}}` · `{{connection}}` · `{{generationType}}`

Anything else stays literal on purpose. Taking on general macro semantics inside
a connection panel would be a bug farm.

### Visibility

Injected messages are returned in the interceptor's `breakdown`, so they appear
in Dry Run and in saved prompt breakdowns attributed to this extension, under
their label. That is the only reason an injected prompt is debuggable rather
than spooky. `breakdown` is **not** gated by the `generation_parameters`
permission — only `parameters` is.

### Limits worth knowing

- **Quiet / raw / batch calls bypass interceptors.** `spindle.generate.quiet()`,
  sidecar summaries, captioning and batch calls do not re-enter this chain, so
  the delta applies to main generation only.
- **Collapse-into-single-message runs after interceptors**, so a preset that
  collapses will fold an injected system prompt into the collapsed message.
- **Priority 120 is late**, which is good for suppression but is not "last
  word": another extension registered later can still append after it.
- World Info and macro interceptors also rewrite messages; this one is strictly
  additive/subtractive so the two do not fight.

## Where state lives

| What | Where | Why |
|---|---|---|
| Prompt library, per-connection prompt selection, samplers, IDR rate, session shape, ranking weights, UI toggles | `{DATA_DIR}/extensions/ecco/storage/ecco.json` | The backend interceptor must read samplers and prompt text at generation time. |
| Allowed / excluded / preferred providers, fallback | Connection `metadata.nanogpt.model_overrides` | The host's NanoGPT provider already applies this. |
| Reasoning | Connection `metadata.reasoningBindings` | The host already resolves this per connection. |

The panel never writes `ecco.json` directly — it sends `ecco:patch` messages and
the backend normalizes, merges, and debounces the write. A malformed patch
cannot wedge generation; a corrupt file falls back to defaults.

## Permissions

`presets`, `generation`, `ui_panels`, `interceptor`,
`generation_parameters`, `cors_proxy`.

`interceptor` and `generation_parameters` are **privileged**, so the host will
not auto-grant them. Grant them in the Extensions panel (owner/admin only), or
the parameters are silently stripped and samplers will appear to do nothing.
`cors_proxy` is used for the per-provider speed lookup and the Proofsheet
hidden-book list.

## Rebuilding

The host serves `dist/frontend.js` and `dist/backend.js`, not `src/`. After
editing `src/`:

```bash
cd data/extensions/ecco/repo
bun build src/backend.ts --outfile dist/backend.js --target bun
bun build src/frontend.ts  --outfile dist/frontend.js --target browser
```

Then restart the extension (Extensions panel → restart, or restart Lumiverse).
The frontend bundle is cache-keyed on size+mtime, so a rebuild is picked up on
the next page load without a hard refresh.

Both bundles are scanned by the host before serving
(`detectDangerousFrontendCapabilities` / `detectDangerousBackendCapabilities`).
Avoid `crypto.randomUUID` in frontend code — use `ctx.uuid.v4()`.

## Tests

```bash
# from the Lumiverse root
bun test data/extensions/ecco/repo/tests/
```

- `pricing.test.ts` — ranking and cost math against a captured real NanoGPT
  provider response (`tests/fixture.json`, 50 providers).
- `panel.test.ts` — renders the real DOM in jsdom with a stub host, and drives
  the interactions (expand, allow, ignore, toggle, rename, filter).
- `backend.test.ts` — config normalization, patch merging, persistence, and the
  interceptor contract.
- `integration.test.ts` — wires the extension's interceptor into the host's
  actual `interceptorPipeline` and asserts the merged parameters.
- `prompts.test.ts` — prompt delta normalization, positioning, substitution,
  and the interceptor contract.
- `migration.test.ts` — v0.5.0 to v0.6.0 prompt migration.
- `picker-cleanup.test.ts` — LumiBooks identification, lorebook picker hiding,
  and the Recently Used group toggle.

`panel.test.ts` needs `jsdom`, which resolves from `frontend/node_modules`, so
run the suite through the repo's bun (it walks up to that install).

## Known limits

- **The parser guard cannot make a model close its tags.** A model that hits
  its token limit mid-reasoning still stops there. The host already closes an
  unterminated delimiter when saving and the UI parser treats an unclosed
  `think` block as reasoning; the guard keeps the parser armed and the tag
  safety net keeps a stray wrapper out of the rendered body.
- Provider ranking is NanoGPT-only; the provider discovery endpoint does not
  exist for other providers.
- The panel reads the active connection from `ctx.connections.getActive()` and
  follows it through `ctx.connections.subscribe()`, so the card marked `Active`
  is the one that would generate. Both are free surfaces shipped by the host;
  `is_default` is only the fallback for hosts that lack them, and for the case
  where the host reports no selection at all (its own acting chain then falls
  through to the DB default, so the panel mirrors that instead of crowning
  nothing). It previously read `is_default` unconditionally, which is why the
  seeded Gemma connection stayed highlighted while a different model generated.
- "Ignore today" expires at local midnight.
- **No tokens-per-second or TTFT data.** The host route
  `POST /api/v1/nanogpt/providers/preview` maps only `provider`, `displayName`,
  `available`, `pricing`, `effectivePricing`, and `quantization`
  (`src/services/nanogpt.service.ts`), dropping the `tps` / `ttftMs` /
  `autoTps` fields that NanoGPT's upstream endpoint does provide. The table
  therefore hides the Tok/s and TTFT columns when no row reports a
  measurement, instead of showing two permanently empty columns. Restoring
  them needs the host route widened, or the extension granted `cors_proxy` and
  fetching `https://nano-gpt.com/api/models/<model>/providers` directly.
- The table keeps all nine columns inside the drawer width at >=1024px; below
  that it scrolls horizontally inside its own wrapper rather than widening the
  panel. Width is continually bought back: there is no `#` column (the rank
  lives in the Score cell's tooltip), input and output price share one
  `IN/OUT $/1M` cell, and only IDR is shown for the session cost — the USD
  twin was pure duplication and is a tooltip on the IDR cell.

## UI conventions (learned the hard way)

- The panel shell is built once (`renderShell`) and only the list, tuning
  block, and rank-button label are patched afterwards. Rebuilding the whole
  root replaced the search input mid-typing and discarded keystrokes, so
  `render()` must never call `renderShell()` again.
- Section open state is persisted in `ui.sectionOpen`, keyed by a stable
  section id (`table:<conn>`, `routing:<conn>`, `reasoning:<conn>`, ...).
  Holding it in the DOM node alone made sections snap shut whenever a provider
  discovery result re-rendered the panel.
- Table sort uses one key per column (`rank` | `in` | `out` | `session` |
  `speed` | `name`) plus `ui.sortDir`. Clicking the active header flips
  direction. Missing values are compared as `NaN` so `sort` keeps natural
  order for them rather than floating every unknown row to the top.
- The `IN/OUT $/1M` header is the one exception to the two-state toggle: it
  cycles four states — in ▲, in ▼, out ▲, out ▼ — because it fronts both price
  columns. `ui.sortBy` still stores `in`/`out` separately so the persisted
  config and the connection-list sort are unchanged; the active header appends
  a lowercase `in`/`out` tag so you can see which half is sorted.
- `~` in the Score cell means the score was adjusted by the precision
  multiplier (it used to spell out `adj`). The cell tooltip carries the rank
  and the full explanation.
- Unknown quantization renders as `?` rather than the word `unknown`; the
  tooltip still says "Precision unknown" and gives the multiplier.
- Row action buttons are fixed-size glyphs with `title` + `aria-label`; word
  labels both reflowed the row under the cursor and pushed the table past the
  drawer width. The alerts block above the table keeps the spelled-out
  "Allow" / "Ignore today" wording.
- An empty allow-list means "no restriction", so rows read `eligible`, not
  `allowed`, and the footer says `no allow-list — all eligible`.
