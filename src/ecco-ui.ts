/**
 * Ecco panel — DOM helpers and styles.
 *
 * The extension UI is plain DOM (no React): the host mounts a real element per
 * drawer tab and this module only owns that subtree. Everything is scoped by
 * the `ecco-` prefix so host styles never leak in and these styles never leak
 * out.
 */

export type Child = Node | string | null | undefined | false

/** Tiny hyperscript. Props: class/text/title/type/value/html/on* /attrs. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, any> | null = null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue
      if (key === 'class') el.className = String(value)
      else if (key === 'text') el.textContent = String(value)
      else if (key === 'html') el.innerHTML = String(value)
      else if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value as EventListener)
      } else if (key === 'value' && (el as any).value !== undefined) {
        ;(el as any).value = value
      } else if (key === 'checked' && (el as any).checked !== undefined) {
        ;(el as any).checked = Boolean(value)
      } else {
        el.setAttribute(key, String(value))
      }
    }
  }
  append(el, children)
  return el
}

export function append(parent: Element, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    parent.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild)
}

export function button(
  label: string,
  onClick: () => void,
  opts: {
    variant?: 'ghost' | 'primary' | 'small'
    title?: string
    disabled?: boolean
    active?: boolean
    /** Fixed pixel width, so a label change cannot reflow the row. */
    width?: number
    /** Accessible name for glyph-only buttons. */
    ariaLabel?: string
  } = {},
) {
  const cls = ['ecco-btn']
  if (opts.variant === 'primary') cls.push('ecco-btn-primary')
  if (opts.variant === 'small') cls.push('ecco-btn-sm')
  if (opts.variant === 'ghost') cls.push('ecco-btn-ghost')
  if (opts.active) cls.push('ecco-on')
  return h('button', {
    class: cls.join(' '),
    type: 'button',
    title: opts.title,
    'aria-label': opts.ariaLabel,
    disabled: opts.disabled,
    text: label,
    style: opts.width ? `width:${opts.width}px;min-width:${opts.width}px;justify-content:center;padding-left:0;padding-right:0` : undefined,
    onClick,
  })
}

export function chip(label: string, opts: { onRemove?: () => void; title?: string; tone?: 'muted' | 'warn' | 'good' } = {}) {
  const el = h('span', { class: `ecco-chip ${opts.tone ? `ecco-chip-${opts.tone}` : ''}`, title: opts.title }, h('span', { text: label }))
  if (opts.onRemove) {
    el.append(h('button', {
      class: 'ecco-chip-x', type: 'button', title: `Remove ${label}`, text: '×',
      onClick: (event: Event) => { event.stopPropagation(); opts.onRemove!() },
    }))
  }
  return el
}

export function badge(text: string, tone: 'good' | 'warn' | 'muted' | 'accent' = 'muted') {
  return h('span', { class: `ecco-badge ecco-badge-${tone}`, text })
}

export function toggleRow(label: string, checked: boolean, onChange: (next: boolean) => void, hint?: string) {
  const input = h('input', { type: 'checkbox', checked }) as HTMLInputElement
  input.addEventListener('change', () => onChange(input.checked))
  return h('label', { class: 'ecco-toggle' },
    input,
    h('span', { class: 'ecco-toggle-body' },
      h('span', { class: 'ecco-toggle-label', text: label }),
      hint ? h('span', { class: 'ecco-hint', text: hint }) : null,
    ),
  )
}

export function numberField(
  label: string,
  value: number | null,
  onChange: (next: number | null) => void,
  opts: { min?: number; max?: number; step?: number; suffix?: string; placeholder?: string; width?: string } = {},
) {
  const input = h('input', {
    class: 'ecco-input ecco-num',
    type: 'number',
    value: value === null || value === undefined ? '' : String(value),
    min: opts.min,
    max: opts.max,
    step: opts.step,
    placeholder: opts.placeholder,
    style: opts.width ? `width:${opts.width}` : undefined,
  }) as HTMLInputElement
  // `change` for a number input fires on blur and on Enter, so a single
  // listener covers both. Adding a separate `blur` handler would emit the
  // patch twice. Escape restores the last committed value.
  const commit = () => {
    const raw = input.value.trim()
    if (raw === '') { onChange(null); return }
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return
    const clamped = Math.min(opts.max ?? Number.POSITIVE_INFINITY, Math.max(opts.min ?? Number.NEGATIVE_INFINITY, parsed))
    input.value = String(clamped)
    onChange(clamped)
  }
  input.addEventListener('change', commit)
  return h('label', { class: 'ecco-field' },
    h('span', { class: 'ecco-field-label', text: label }),
    h('span', { class: 'ecco-field-control' }, input, opts.suffix ? h('span', { class: 'ecco-suffix', text: opts.suffix }) : null),
  )
}

export function textField(label: string, value: string, onChange: (next: string) => void, opts: { placeholder?: string; wide?: boolean } = {}) {
  const input = h('input', { class: 'ecco-input', type: 'text', value, placeholder: opts.placeholder }) as HTMLInputElement
  const commit = () => {
    const next = input.value.trim()
    if (next) onChange(next)
  }
  input.addEventListener('change', commit)
  input.addEventListener('blur', commit)
  input.addEventListener('keydown', (event: KeyboardEvent) => { if (event.key === 'Enter') { event.preventDefault(); commit() } })
  return h('label', { class: `ecco-field ${opts.wide ? 'ecco-field-wide' : ''}` },
    h('span', { class: 'ecco-field-label', text: label }),
    input,
  )
}

/**
 * Multiline text editor.
 *
 * Commits on blur, not on every keystroke: each change sends a config patch and
 * re-renders the list, which would fight the caret while you type a paragraph.
 * The value is written back through `applyIncomingConfig`, so a patch from
 * another tab still lands.
 */
export function textArea(
  value: string,
  onChange: (next: string) => void,
  opts: { rows?: number; placeholder?: string; ariaLabel?: string } = {},
) {
  const el = h('textarea', {
    class: 'ecco-input ecco-textarea',
    rows: opts.rows ?? 4,
    placeholder: opts.placeholder,
    'aria-label': opts.ariaLabel,
    value,
  }) as HTMLTextAreaElement
  let last = value
  el.addEventListener('blur', () => {
    if (el.value === last) return
    last = el.value
    onChange(el.value)
  })
  return el
}

export function selectField<T extends string>(
  label: string,
  value: T,
  options: Array<{ value: T; label: string }>,
  onChange: (next: T) => void,
) {
  const select = h('select', { class: 'ecco-input ecco-select' }) as HTMLSelectElement
  for (const option of options) {
    const el = h('option', { value: option.value, text: option.label }) as HTMLOptionElement
    if (option.value === value) el.selected = true
    select.append(el)
  }
  select.addEventListener('change', () => onChange(select.value as T))
  return h('label', { class: 'ecco-field' },
    h('span', { class: 'ecco-field-label', text: label }),
    select,
  )
}

export function section(title: string, children: Child[], opts: {
  hint?: string
  actions?: HTMLElement[]
  open?: boolean
  onToggle?: (open: boolean) => void
  /** Stable id used to persist the open state across re-renders. */
  id?: string
} = {}) {
  const body = h('div', { class: 'ecco-section-body' }, ...children)
  let isOpen = opts.open ?? true
  body.style.display = isOpen ? '' : 'none'
  const caret = h('span', { class: 'ecco-section-caret', text: isOpen ? '▾' : '▸' })
  const head = h('div', {
    class: 'ecco-section-head',
    // The section head is a disclosure control; without this a keyboard user
    // cannot open it and screen readers announce it as plain text.
    role: 'button',
    tabindex: '0',
    'aria-expanded': String(isOpen),
    'aria-label': title,
    onClick: () => {
      isOpen = !isOpen
      body.style.display = isOpen ? '' : 'none'
      caret.textContent = isOpen ? '▾' : '▸'
      head.setAttribute('aria-expanded', String(isOpen))
      opts.onToggle?.(isOpen)
    },
    onKeydown: (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      // Only when the head itself has focus, so nested controls keep working.
      if (event.target !== head) return
      event.preventDefault()
      head.click()
    },
  },
    caret,
    h('span', { class: 'ecco-section-title', text: title }),
    opts.hint ? h('span', { class: 'ecco-hint ecco-section-hint', text: opts.hint }) : null,
    opts.actions ? h('span', { class: 'ecco-section-actions', onClick: (e: Event) => e.stopPropagation() }, ...opts.actions) : null,
  )
  return h('div', { class: 'ecco-section' }, head, body)
}

export const ECCO_STYLE = `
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
`
