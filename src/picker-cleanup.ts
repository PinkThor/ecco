/**
 * Picker cleanup — host UI hygiene that cannot be expressed through a data
 * model.
 *
 * Two DOM-level tweaks, both independent of the Ecco panel itself:
 *
 *  1. Lorebook pickers: LumiBooks creates a summary book and a codex mirror
 *     per chat and marks them with `lumibooks_*` metadata. Those books are
 *     auto-managed; listing dozens of them in the "Add" dropdowns buries the
 *     hand-authored books. Hide them in multi-select world-book pickers only
 *     (the always-active and this-chat "Add" pickers). The lorebook workspace
 *     keeps the same default filter for its Available group, with a Show
 *     managed action to reveal them. Detection uses the same signals
 *     Proofsheet uses: a `lumibooks_*` metadata key, a
 *     "managed by LumiBooks" description, or the LumiBooks name prefix.
 *  2. Connection picker: "Recently Used" is rendered as a fixed, always-open
 *     group. Collapse it by default and make its header a real toggle so it
 *     stays one click away.
 *
 * The host has no extension hook for either list, so this observes the DOM
 * and patches the rendered nodes. React re-renders recreate nodes, hence the
 * MutationObserver. Hidden options are display:none, so keyboard traversal is
 * handled here as well (React's arrow logic would otherwise walk through
 * invisible options and Enter could select one).
 */

export interface PickerCleanupSettings {
  hideLumibooks: boolean
  collapseRecentConnections: boolean
}

export interface WorldBookLike {
  name: string
  description?: string | null
  metadata?: Record<string, unknown> | null
}

interface PickerCleanupOptions {
  getSettings: () => PickerCleanupSettings
  fetchBooks?: () => Promise<WorldBookLike[]>
  /** Names Proofsheet marks hidden (attached card lorebooks), fetched through the backend. */
  fetchExtraHidden?: () => Promise<string[]>
}

export interface PickerCleanupHandle {
  /** Re-apply after a settings change. */
  refresh: () => void
  /** Stop observing and restore every node this module touched. */
  dispose: () => void
}

export const PICKER_CLEANUP_STYLE = `
.ecco-lumibooks-hidden { display: none !important; }
[data-ecco-recent] { cursor: pointer; user-select: none; }
[data-ecco-recent]::after { content: "▸"; margin-left: auto; font-size: 10px; opacity: .65; transition: transform .12s ease; }
[data-ecco-recent][aria-expanded="true"]::after { transform: rotate(90deg); }
[data-ecco-recent]:focus-visible { outline: 1px solid var(--lumiverse-primary, #38bdf8); outline-offset: 2px; border-radius: 4px; }
`

const HIDDEN_CLASS = 'ecco-lumibooks-hidden'
const HIDDEN_MARK = 'data-ecco-lmb-hidden'
const FILTERED_CLASS = 'ecco-lmb-filtered'
const LISTBOX_MARK = 'data-ecco-lmb-filtered'
const RECENT_TOGGLE_CLASS = 'ecco-recent-toggle'
const RECENT_MARK = 'data-ecco-recent'
const RECENT_COLLAPSED = 'data-ecco-collapsed'
const LUMIBOOKS_NAME_RE = /^LumiBooks(?:\s*-\s*|\s+Codex\b|\s*$)/i
const MANAGED_DESCRIPTION_RE = /managed by lumibooks/i

/** Same identification Proofsheet uses for the "managed" badge. */
export function isLumibooksBook(book: WorldBookLike): boolean {
  const meta = book.metadata
  if (meta && typeof meta === 'object') {
    for (const key of Object.keys(meta)) {
      if (key.startsWith('lumibooks_')) return true
    }
  }
  if (typeof book.description === 'string' && MANAGED_DESCRIPTION_RE.test(book.description)) return true
  return LUMIBOOKS_NAME_RE.test((book.name ?? '').trim())
}

function optionLabel(option: Element): string {
  return (option.getAttribute('aria-label') ?? option.textContent ?? '').trim()
}

/**
 * React rewrites an option's className whenever its hover/active state
 * changes, which would wipe a class-only hide. The data attribute and inline
 * display are not props React manages here, so they survive re-renders.
 */
function isHiddenOption(option: Element): boolean {
  return option.hasAttribute(HIDDEN_MARK) || option.classList.contains(HIDDEN_CLASS) || (option as HTMLElement).style?.display === 'none'
}

function isPickerListbox(listbox: HTMLElement): boolean {
  return listbox.getAttribute('role') === 'listbox'
}

function popoverForSearchInput(input: HTMLInputElement): HTMLElement | null {
  const popover = input.parentElement?.parentElement
  return popover && popover.querySelector(':scope > [role="listbox"]') ? popover : null
}

export function installPickerCleanup(options: PickerCleanupOptions): PickerCleanupHandle {
  const settings = () => options.getSettings?.() ?? { hideLumibooks: true, collapseRecentConnections: true }
  const fetchBooks = options.fetchBooks ?? defaultFetchBooks
  const fetchExtraHidden = options.fetchExtraHidden ?? (async () => [])

  let disposed = false
  let allNames = new Set<string>()
  let hiddenNames = new Set<string>()
  let lastBooksAttempt = 0
  let booksInflight: Promise<void> | null = null
  const recentTouched = new WeakSet<HTMLElement>()
  const recentContents = new WeakMap<HTMLElement, HTMLElement>()

  async function loadBooks(): Promise<void> {
    if (disposed || !settings().hideLumibooks) return
    // Successful lookups are fresh for 5s; failed ones wait 30s before a retry.
    const wait = allNames.size > 0 ? 5000 : 30000
    if (Date.now() - lastBooksAttempt < wait) return
    if (booksInflight) return booksInflight
    lastBooksAttempt = Date.now()
    booksInflight = (async () => {
      try {
        const [books, extra] = await Promise.all([
          fetchBooks(),
          fetchExtraHidden().catch(() => []),
        ])
        if (disposed) return
        allNames = new Set(books.map((book) => book.name))
        hiddenNames = new Set([
          ...books.filter(isLumibooksBook).map((book) => book.name),
          ...(Array.isArray(extra) ? extra : []).filter((name): name is string => typeof name === 'string' && name.length > 0),
        ])
        decorateAllListboxes()
      } catch {
        // A failed lookup must never break the picker; retry on a later open.
      } finally {
        booksInflight = null
      }
    })()
    return booksInflight
  }

  function decorateListbox(listbox: HTMLElement): void {
    if (!settings().hideLumibooks || !isPickerListbox(listbox)) return
    void loadBooks()
    // Only the multi-select pickers ("Add ...") hide generated books. The
    // single-select book selector stays complete so a book can still be opened.
    if (listbox.getAttribute('aria-multiselectable') !== 'true') {
      listbox.classList.remove(FILTERED_CLASS)
      listbox.removeAttribute(LISTBOX_MARK)
      return
    }
    const options = Array.from(listbox.querySelectorAll<HTMLElement>('[role="option"]'))
    const isLorebookPicker = options.some((option) => allNames.has(optionLabel(option)))
    if (!isLorebookPicker) {
      listbox.classList.remove(FILTERED_CLASS)
      listbox.removeAttribute(LISTBOX_MARK)
      return
    }
    listbox.classList.add(FILTERED_CLASS)
    listbox.setAttribute(LISTBOX_MARK, 'true')
    for (const option of options) {
      const label = optionLabel(option)
      const hide = hiddenNames.has(label) || LUMIBOOKS_NAME_RE.test(label)
      if (hide) {
        option.setAttribute(HIDDEN_MARK, 'true')
        option.classList.add(HIDDEN_CLASS)
        option.style.display = 'none'
      } else if (option.hasAttribute(HIDDEN_MARK)) {
        option.removeAttribute(HIDDEN_MARK)
        option.classList.remove(HIDDEN_CLASS)
        option.style.display = ''
      }
    }
  }

  function decorateAllListboxes(): void {
    for (const listbox of Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]'))) {
      decorateListbox(listbox)
    }
  }

  function visibleOptions(listbox: HTMLElement): HTMLElement[] {
    return Array.from(listbox.querySelectorAll<HTMLElement>('[role="option"]'))
      .filter((option) => !isHiddenOption(option))
  }

  /**
   * Skip hidden options when moving the highlight. React's own handler keys
   * off the positional index, which includes options we hid, and focusing a
   * display:none option silently fails.
   */
  function onKeyDown(event: KeyboardEvent): void {
    if (!settings().hideLumibooks) return
    const target = event.target as HTMLElement | null
    if (!target) return
    let listbox = target.closest?.('[role="listbox"]') as HTMLElement | null
    let fromSearch = false
    if (!listbox && target.tagName === 'INPUT') {
      const input = target as HTMLInputElement
      const popover = popoverForSearchInput(input)
      const candidate = popover?.querySelector<HTMLElement>(':scope > [role="listbox"]')
      if (candidate) {
        listbox = candidate
        fromSearch = true
      }
    }
    if (!listbox || !listbox.hasAttribute(LISTBOX_MARK)) return

    const visible = visibleOptions(listbox)
    const isArrow = event.key === 'ArrowDown' || event.key === 'ArrowUp'
    const isJump = event.key === 'Home' || event.key === 'End'
    // Home/End in the search input belong to the text caret, not the list.
    if (fromSearch && isJump) return
    if (isArrow || isJump) {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (visible.length === 0) return
      let next: HTMLElement | undefined
      if (fromSearch) {
        next = event.key === 'ArrowUp' || event.key === 'End' ? visible[visible.length - 1] : visible[0]
      } else {
        const current = target.closest?.('[role="option"]') as HTMLElement | null
        const index = current ? visible.indexOf(current) : -1
        if (event.key === 'Home') next = visible[0]
        else if (event.key === 'End') next = visible[visible.length - 1]
        else if (event.key === 'ArrowDown') next = visible[Math.min(index + 1, visible.length - 1)] ?? visible[0]
        else next = visible[Math.max(index - 1, 0)] ?? visible[visible.length - 1]
      }
      next?.focus()
      return
    }

    if (fromSearch && event.key === 'Enter') {
      // React would toggle the option at its own active index, which may be a
      // hidden LumiBooks row. Toggle the first visible match instead.
      const active = listbox.querySelector<HTMLElement>('[role="option"][tabindex="0"]')
      if (active && isHiddenOption(active)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        const first = visible[0]
        if (first) {
          first.focus()
          first.click()
        }
      }
    }
  }

  function applyRecent(header: HTMLElement): void {
    const enabled = settings().collapseRecentConnections
    const content = header.nextElementSibling as HTMLElement | null
    if (!enabled) {
      if (header.hasAttribute(RECENT_MARK)) {
        header.classList.remove(RECENT_TOGGLE_CLASS)
        header.removeAttribute('role')
        header.removeAttribute('tabindex')
        header.removeAttribute('aria-expanded')
        header.removeAttribute(RECENT_MARK)
        header.removeAttribute(RECENT_COLLAPSED)
      }
      if (content) content.style.display = ''
      recentContents.delete(header)
      return
    }
    if (!content) return
    if (!header.hasAttribute(RECENT_COLLAPSED)) header.setAttribute(RECENT_COLLAPSED, 'true')
    header.setAttribute(RECENT_MARK, 'true')
    header.classList.add(RECENT_TOGGLE_CLASS)
    header.setAttribute('role', 'button')
    header.setAttribute('tabindex', '0')
    const collapsed = header.getAttribute(RECENT_COLLAPSED) === 'true'
    header.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
    content.style.display = collapsed ? 'none' : ''
    recentContents.set(header, content)
    if (!recentTouched.has(header)) {
      recentTouched.add(header)
      const toggle = () => {
        if (disposed || !settings().collapseRecentConnections) return
        const next = header.getAttribute(RECENT_COLLAPSED) !== 'true'
        header.setAttribute(RECENT_COLLAPSED, next ? 'true' : 'false')
        applyRecent(header)
      }
      header.addEventListener('click', toggle)
      header.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        toggle()
      })
    }
  }

  function scanRecent(): void {
    for (const header of Array.from(document.querySelectorAll<HTMLElement>('[class*="recentHeader"]'))) {
      applyRecent(header)
    }
  }

  function nodeNeedsScan(node: Node): boolean {
    if (!(node instanceof Element)) return false
    if (node.matches('[role="listbox"], [class*="recentHeader"]')) return true
    if (node.querySelector('[role="listbox"], [class*="recentHeader"]')) return true
    return !!node.closest('[role="listbox"]')
  }

  function scanForNode(node: Node): void {
    if (!(node instanceof Element)) return
    if (node.matches('[role="listbox"]')) {
      decorateListbox(node)
      return
    }
    const enclosing = node.closest('[role="listbox"]') as HTMLElement | null
    if (enclosing) {
      decorateListbox(enclosing)
      return
    }
    const recent = node.closest('[class*="recentHeader"]') as HTMLElement | null
    if (recent) {
      applyRecent(recent)
      return
    }
    for (const listbox of Array.from(node.querySelectorAll<HTMLElement>('[role="listbox"]'))) {
      decorateListbox(listbox)
    }
    for (const header of Array.from(node.querySelectorAll<HTMLElement>('[class*="recentHeader"]'))) {
      applyRecent(header)
    }
  }

  let observer: MutationObserver | null = null
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    observer = new MutationObserver((mutations) => {
      if (disposed) return
      for (const mutation of mutations) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (nodeNeedsScan(node)) scanForNode(node)
        }
        // The recent content container can be rebuilt without the header being
        // replaced; re-hide it whenever React repopulates the folder group.
        const target = mutation.target as Element | null
        const group = target?.closest?.('[class*="folderGroup"]') as HTMLElement | null
        if (group) {
          for (const header of Array.from(group.querySelectorAll<HTMLElement>('[class*="recentHeader"]'))) {
            applyRecent(header)
          }
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
  }

  document.addEventListener('keydown', onKeyDown, true)

  // Initial pass over whatever is already rendered.
  decorateAllListboxes()
  scanRecent()

  return {
    refresh: () => {
      if (disposed) return
      if (settings().hideLumibooks) {
        // decorateListbox() asks for the book list itself when a picker is
        // present. Fetching here unconditionally made config broadcast on
        // page load pull every world book and Proofsheet's hidden list even
        // though no picker was open.
        for (const listbox of Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]'))) {
          decorateListbox(listbox)
        }
      } else {
        for (const listbox of Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]'))) {
          listbox.classList.remove(FILTERED_CLASS)
          listbox.removeAttribute(LISTBOX_MARK)
          for (const option of Array.from(listbox.querySelectorAll<HTMLElement>(`[${HIDDEN_MARK}]`))) {
            option.removeAttribute(HIDDEN_MARK)
            option.classList.remove(HIDDEN_CLASS)
            option.style.display = ''
          }
        }
      }
      scanRecent()
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      observer = null
      document.removeEventListener('keydown', onKeyDown, true)
      for (const listbox of Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]'))) {
        listbox.classList.remove(FILTERED_CLASS)
        listbox.removeAttribute(LISTBOX_MARK)
      }
      for (const option of Array.from(document.querySelectorAll<HTMLElement>(`[${HIDDEN_MARK}]`))) {
        option.removeAttribute(HIDDEN_MARK)
        option.classList.remove(HIDDEN_CLASS)
        option.style.display = ''
      }
      for (const header of Array.from(document.querySelectorAll<HTMLElement>('[class*="recentHeader"]'))) {
        if (header.hasAttribute(RECENT_MARK)) {
          header.classList.remove(RECENT_TOGGLE_CLASS)
          header.removeAttribute('role')
          header.removeAttribute('tabindex')
          header.removeAttribute('aria-expanded')
          header.removeAttribute(RECENT_MARK)
          header.removeAttribute(RECENT_COLLAPSED)
        }
        const content = recentContents.get(header) ?? (header.nextElementSibling as HTMLElement | null)
        if (content) content.style.display = ''
      }
    },
  }
}

/** Default book lookup: the same session-authenticated endpoint the panel uses. */
async function defaultFetchBooks(): Promise<WorldBookLike[]> {
  const all: WorldBookLike[] = []
  let offset = 0
  for (let page = 0; page < 50; page++) {
    const res = await fetch(`/api/v1/world-books?limit=200&offset=${offset}`, { credentials: 'same-origin' })
    if (!res.ok) break
    const body = await res.json()
    const rows = Array.isArray(body?.data) ? body.data : []
    all.push(...rows)
    offset += rows.length
    if (rows.length === 0 || all.length >= (typeof body?.total === 'number' ? body.total : all.length)) break
  }
  return all
}
