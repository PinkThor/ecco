/**
 * Picker cleanup tests.
 *
 * These drive the real DOM in jsdom: the module patches nodes the host's
 * React renders, so a test of the predicates alone would not catch a selector
 * or class regression.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { installPickerCleanup, isLumibooksBook, PICKER_CLEANUP_STYLE, type PickerCleanupHandle } from '../src/picker-cleanup'
import { defaultConfig, normalizeConfig } from '../src/ecco-config'

const globalKeys = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'Event', 'MouseEvent', 'KeyboardEvent'] as const
const previous: Record<string, unknown> = {}
let win: JSDOM['window']

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:7860/' })
  win = dom.window
  for (const key of globalKeys) {
    previous[key] = (globalThis as any)[key]
    ;(globalThis as any)[key] = (win as any)[key]
  }
  return win
}

function restoreDom() {
  for (const key of globalKeys) {
    ;(globalThis as any)[key] = previous[key]
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const BOOKS = [
  { name: 'LumiBooks - 22 Oct 2026, 17.10.19', metadata: { lumibooks_chat_id: 'chat-1' } },
  { name: 'LumiBooks Codex [Do Not Edit] - 16 Oct 2026', metadata: { lumibooks_codex_chat_id: 'chat-2' } },
  { name: 'Renamed Codex', description: 'LumiBooks-managed — rewritten on every codex update', metadata: { lumibooks_chat_id: 'chat-3' } },
  { name: 'Core — Voice & Frame', metadata: {} },
  { name: 'Sample — Depth', metadata: {} },
]

function pickerDom(options: Array<{ label: string; multi: boolean }>): HTMLElement {
  const host = document.createElement('div')
  host.innerHTML = `
    <div class="popover">
      <div class="searchRow"><input type="text" placeholder="Search world books…" /></div>
      <div role="listbox" aria-label="Add always-active lorebooks" aria-multiselectable="true" tabindex="-1">
        ${options.map((option, index) => `<button type="button" role="option" data-opt-idx="${index}" tabindex="${index === 0 ? 0 : -1}" aria-label="${option.label.replace(/"/g, '&quot;')}"><span>${option.label}</span></button>`).join('')}
      </div>
    </div>`
  document.body.append(host)
  return host
}

let handle: PickerCleanupHandle | null = null

beforeEach(() => {
  installDom()
  const style = document.createElement('style')
  style.textContent = PICKER_CLEANUP_STYLE
  document.head.append(style)
})

afterEach(() => {
  handle?.dispose()
  handle = null
  restoreDom()
})

describe('LumiBooks identification', () => {
  test('metadata, description and name prefix all mark a generated book', () => {
    expect(isLumibooksBook(BOOKS[0])).toBe(true)
    expect(isLumibooksBook(BOOKS[1])).toBe(true)
    expect(isLumibooksBook(BOOKS[2])).toBe(true)
    expect(isLumibooksBook(BOOKS[3])).toBe(false)
    expect(isLumibooksBook({ name: 'Lorebook - The Doyle Family', metadata: { lumibooks_created_at: 1 } })).toBe(true)
    expect(isLumibooksBook({ name: 'Lumibooks codex - old', metadata: {} })).toBe(true)
  })

  test('config defaults enable both picker tweaks and preserves explicit off', () => {
    const base = defaultConfig()
    expect(base.hideLumibooksInPickers).toBe(true)
    expect(base.collapseRecentConnections).toBe(true)
    const off = normalizeConfig({ hideLumibooksInPickers: false, collapseRecentConnections: false })
    expect(off.hideLumibooksInPickers).toBe(false)
    expect(off.collapseRecentConnections).toBe(false)
  })
})

describe('lorebook picker hiding', () => {
  test('does not fetch book lists on a config refresh while no picker exists', async () => {
    let bookFetches = 0
    let hiddenFetches = 0
    handle = installPickerCleanup({
      getSettings: () => ({ hideLumibooks: true, collapseRecentConnections: true }),
      fetchBooks: async () => { bookFetches += 1; return BOOKS },
      fetchExtraHidden: async () => { hiddenFetches += 1; return [] },
    })
    handle.refresh()
    await tick()
    expect(bookFetches).toBe(0)
    expect(hiddenFetches).toBe(0)

    // The list is still loaded as soon as a picker actually appears.
    const host = pickerDom(BOOKS.map((book) => ({ label: book.name, multi: true })))
    await tick()
    await tick()
    expect(bookFetches).toBe(1)
    expect(hiddenFetches).toBe(1)
    expect(host.querySelectorAll('.ecco-lumibooks-hidden').length).toBe(3)
  })

  test('hides generated books only in the multi-select world-book picker', async () => {
    const host = pickerDom(BOOKS.map((book) => ({ label: book.name, multi: true })))
    // A single-select book selector in the same document must stay complete.
    const single = document.createElement('div')
    single.innerHTML = `<div role="listbox" aria-label="Select world book" tabindex="-1">${BOOKS.map((book, index) => `<button type="button" role="option" data-opt-idx="${index}" aria-label="${book.name.replace(/"/g, '&quot;')}"></button>`).join('')}</div>`
    document.body.append(single)

    handle = installPickerCleanup({ getSettings: () => ({ hideLumibooks: true, collapseRecentConnections: true }), fetchBooks: async () => BOOKS })
    await tick()
    await tick()

    const multi = host.querySelector('[role="listbox"]')!
    const hidden = Array.from(multi.querySelectorAll<HTMLElement>('[role="option"]')).filter((option) => option.classList.contains('ecco-lumibooks-hidden'))
    expect(hidden.map((option) => option.getAttribute('aria-label'))).toEqual([
      BOOKS[0].name,
      BOOKS[1].name,
      BOOKS[2].name,
    ])
    expect(multi.classList.contains('ecco-lmb-filtered')).toBe(true)
    expect(single.querySelectorAll('.ecco-lumibooks-hidden').length).toBe(0)
  })

  test('re-applies after React re-creates option nodes', async () => {
    const host = pickerDom(BOOKS.map((book) => ({ label: book.name, multi: true })))
    handle = installPickerCleanup({ getSettings: () => ({ hideLumibooks: true, collapseRecentConnections: true }), fetchBooks: async () => BOOKS })
    await tick()
    await tick()
    const listbox = host.querySelector('[role="listbox"]')!
    // Simulate React re-rendering the list with fresh nodes.
    listbox.innerHTML = BOOKS.map((book, index) => `<button type="button" role="option" data-opt-idx="${index}" tabindex="${index === 0 ? 0 : -1}" aria-label="${book.name.replace(/"/g, '&quot;')}"></button>`).join('')
    await tick()
    await tick()
    expect(listbox.querySelectorAll('.ecco-lumibooks-hidden').length).toBe(3)
  })

  test('also hides the books Proofsheet marks hidden', async () => {
    const host = pickerDom(BOOKS.map((book) => ({ label: book.name, multi: true })))
    handle = installPickerCleanup({
      getSettings: () => ({ hideLumibooks: true, collapseRecentConnections: true }),
      fetchBooks: async () => BOOKS,
      fetchExtraHidden: async () => ['Sample — Depth'],
    })
    await tick()
    await tick()
    const listbox = host.querySelector('[role="listbox"]')!
    const hidden = Array.from(listbox.querySelectorAll<HTMLElement>('.ecco-lumibooks-hidden'))
      .map((option) => option.getAttribute('aria-label'))
    expect(hidden).toContain('Sample — Depth')
    expect(hidden).not.toContain('Core — Voice & Frame')
  })

  test('keyboard arrows skip hidden options and Enter never picks a hidden one', async () => {
    const host = pickerDom(BOOKS.map((book) => ({ label: book.name, multi: true })))
    handle = installPickerCleanup({ getSettings: () => ({ hideLumibooks: true, collapseRecentConnections: true }), fetchBooks: async () => BOOKS })
    await tick()
    await tick()
    const input = host.querySelector('input') as HTMLInputElement
    const visible = Array.from(host.querySelectorAll<HTMLElement>('[role="option"]')).filter((option) => !option.classList.contains('ecco-lumibooks-hidden'))
    input.focus()

    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(visible[0])

    visible[0].dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(visible[1])

    // Search Enter with React's active option still on the hidden first row.
    // Ensure React's active option is the hidden first row.
    for (const option of Array.from(host.querySelectorAll<HTMLElement>('[role="option"]'))) option.tabIndex = -1
    const active = host.querySelector<HTMLElement>('[role="option"]')!
    active.tabIndex = 0
    let clicks = 0
    visible[0].addEventListener('click', () => { clicks++ })
    input.focus()
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(clicks).toBe(1)
  })

  test('turning the setting off restores hidden options', async () => {
    let on = true
    const host = pickerDom(BOOKS.map((book) => ({ label: book.name, multi: true })))
    handle = installPickerCleanup({ getSettings: () => ({ hideLumibooks: on, collapseRecentConnections: true }), fetchBooks: async () => BOOKS })
    await tick()
    await tick()
    const listbox = host.querySelector('[role="listbox"]')!
    expect(listbox.querySelectorAll('.ecco-lumibooks-hidden').length).toBe(3)
    on = false
    handle.refresh()
    expect(listbox.querySelectorAll('.ecco-lumibooks-hidden').length).toBe(0)
    expect(listbox.classList.contains('ecco-lmb-filtered')).toBe(false)
  })
})

describe('Recently Used group', () => {
  function recentDom(): { header: HTMLElement; content: HTMLElement } {
    const host = document.createElement('div')
    host.innerHTML = `<div class="_folderGroup_zkhos_1"><div class="_recentHeader_zkhos_13"><svg class="lucide lucide-history"></svg><span class="_folderName_zkhos_52">Recently Used</span><span class="_folderCount_zkhos_63">3</span></div><div id="_r_62_"><button type="button">Cheap, Actually Amazing</button></div></div>`
    document.body.append(host)
    return { header: host.querySelector('[class*="recentHeader"]') as HTMLElement, content: host.querySelector('#_r_62_') as HTMLElement }
  }

  test('starts collapsed and expands/collapses on header activation', () => {
    const { header, content } = recentDom()
    handle = installPickerCleanup({ getSettings: () => ({ hideLumibooks: true, collapseRecentConnections: true }), fetchBooks: async () => [] })
    expect(content.style.display).toBe('none')
    expect(header.getAttribute('role')).toBe('button')
    expect(header.getAttribute('aria-expanded')).toBe('false')
    header.click()
    expect(content.style.display).toBe('')
    expect(header.getAttribute('aria-expanded')).toBe('true')
    header.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(content.style.display).toBe('none')
    expect(header.getAttribute('aria-expanded')).toBe('false')
  })

  test('turning the setting off expands and removes toggle semantics', () => {
    let on = true
    const { header, content } = recentDom()
    handle = installPickerCleanup({ getSettings: () => ({ hideLumibooks: true, collapseRecentConnections: on }), fetchBooks: async () => [] })
    expect(content.style.display).toBe('none')
    on = false
    handle.refresh()
    expect(content.style.display).toBe('')
    expect(header.getAttribute('role')).toBeNull()
    expect(header.classList.contains('ecco-recent-toggle')).toBe(false)
  })
})
