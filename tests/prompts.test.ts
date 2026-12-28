/**
 * Prompt delta: normalization, positioning, substitution, and the interceptor
 * contract.
 *
 * The positioning tests are the important ones. An interceptor can only reach
 * three reliable places in an assembled prompt — before everything, after
 * everything, and beside a message flagged `__isChatHistory`. Any test that
 * asserts on a preset block would be asserting on something the contract does
 * not expose.
 */
import { describe, expect, test } from 'bun:test'
import {
  MAX_PROMPT_ITEMS,
  applyPromptDeltas,
  depthInsertionIndex,
  normalizeLibrary,
  normalizePromptDelta,
  normalizeSelection,
  resolvePrompts,
  substitutePromptText,
  type PromptDelta,
} from '../src/ecco-prompts'

const item = (patch: Partial<PromptDelta> = {}): PromptDelta => ({
  id: 'p1',
  label: 'Note',
  text: 'hello',
  position: 'tail',
  role: 'system',
  depth: 0,
  enabled: true,
  ...patch,
})

/** A prompt shaped like assembly output: system blocks, turns, post-history. */
const assembled = () => [
  { role: 'system', content: 'preset: main prompt' },
  { role: 'system', content: 'preset: world info' },
  { role: 'user', content: 'turn 1', __isChatHistory: true },
  { role: 'assistant', content: 'reply 1', __isChatHistory: true },
  { role: 'user', content: 'turn 2', __isChatHistory: true },
  { role: 'assistant', content: 'reply 2', __isChatHistory: true },
  { role: 'system', content: 'preset: post-history instructions' },
]

describe('prompt delta normalization', () => {
  test('defaults to tail/system, the cache-friendly position', () => {
    const parsed = normalizePromptDelta({ text: 'x' })!
    expect(parsed.position).toBe('tail')
    expect(parsed.role).toBe('system')
    expect(parsed.enabled).toBe(true)
  })

  test('rejects an unknown position or role instead of storing it', () => {
    const parsed = normalizePromptDelta({ position: 'middle', role: 'robot' })!
    expect(parsed.position).toBe('tail')
    expect(parsed.role).toBe('system')
  })

  test('clamps depth and text length', () => {
    const deep = normalizePromptDelta({ depth: 10_000 })!
    expect(deep.depth).toBe(200)
    const negative = normalizePromptDelta({ depth: -5 })!
    expect(negative.depth).toBe(0)
    const long = normalizePromptDelta({ text: 'x'.repeat(50_000) })!
    expect(long.text.length).toBe(20_000)
  })

  test('an empty draft is kept, not dropped', () => {
    // Adding a prompt creates an empty draft; dropping it would make the Add
    // button appear to do nothing on the very next render.
    const library = normalizeLibrary([{ text: '' }])
    expect(library.length).toBe(1)
    expect(library[0].text).toBe('')
  })

  test('caps the library size', () => {
    const many = Array.from({ length: 90 }, (_, index) => ({ text: `n${index}`, id: `p${index}` }))
    expect(normalizeLibrary(many).length).toBe(MAX_PROMPT_ITEMS)
  })

  test('a non-object entry is discarded rather than throwing', () => {
    expect(normalizeLibrary([null, 'nope', { text: 'ok' }]).length).toBe(1)
  })

  test('duplicate ids are made unique, because a selection refers to them', () => {
    const library = normalizeLibrary([{ id: 'same', text: 'a' }, { id: 'same', text: 'b' }])
    expect(new Set(library.map((item) => item.id)).size).toBe(2)
  })

  test('a selection dedupes ids and drops non-strings', () => {
    const selection = normalizeSelection({ enabled: true, active: ['a', 'a', 5, null, 'b'] })
    expect(selection).toEqual({ enabled: true, active: ['a', 'b'] })
  })

  test('a selection defaults to off with nothing active', () => {
    expect(normalizeSelection(null)).toEqual({ enabled: false, active: [] })
  })
})

describe('prompt text substitution', () => {
  const vars = { model: 'deepseek-v4', provider: 'nanogpt', connection: 'Main', generationType: 'normal' }

  test('replaces the supported context keys', () => {
    expect(substitutePromptText('running {{model}} via {{provider}}', vars)).toBe('running deepseek-v4 via nanogpt')
    expect(substitutePromptText('{{generationType}}', vars)).toBe('normal')
    expect(substitutePromptText('{{ generationType }}', vars)).toBe('normal')
  })

  test('leaves unmatched macros literal on purpose', () => {
    // Assembly already ran; {{char}} would have been resolved there. Rewriting
    // it here would silently disagree with the preset.
    expect(substitutePromptText('{{char}} and {{user}}', vars)).toBe('{{char}} and {{user}}')
  })

  test('a missing value stays literal rather than rendering "undefined"', () => {
    expect(substitutePromptText('{{model}}', {})).toBe('{{model}}')
  })
})

describe('prompt delta positioning', () => {
  test('tail lands after everything, including post-history instructions', () => {
    const result = applyPromptDeltas(assembled(), [item()])
    expect(result.messages.at(-1)).toEqual({ role: 'system', content: 'hello' })
    expect(result.messages.length).toBe(8)
  })

  test('head lands before the first preset block', () => {
    const result = applyPromptDeltas(assembled(), [item({ position: 'head' })])
    expect(result.messages[0]).toEqual({ role: 'system', content: 'hello' })
    expect(result.messages[1].content).toBe('preset: main prompt')
  })

  test('head order is preserved when several are prepended', () => {
    const result = applyPromptDeltas(assembled(), [
      item({ id: 'a', text: 'first' }),
      item({ id: 'b', text: 'second', position: 'head' }),
      item({ id: 'c', text: 'third', position: 'head' }),
    ])
    expect(result.messages.slice(0, 2).map((m) => m.content)).toEqual(['second', 'third'])
  })

  test('depth 0 inserts after the last stored turn, before post-history', () => {
    const result = applyPromptDeltas(assembled(), [item({ position: 'depth', depth: 0 })])
    const contents = result.messages.map((m) => m.content)
    expect(contents.indexOf('hello')).toBe(contents.indexOf('reply 2') + 1)
    expect(contents.at(-1)).toBe('preset: post-history instructions')
  })

  test('depth 1 inserts before the last stored message', () => {
    const result = applyPromptDeltas(assembled(), [item({ position: 'depth', depth: 1 })])
    const contents = result.messages.map((m) => m.content)
    // One message back from the end of history, i.e. between turn 2 and reply 2.
    expect(contents.indexOf('hello')).toBe(contents.indexOf('reply 2') - 1)
  })

  test('depth beyond the available history clamps to the first turn', () => {
    const result = applyPromptDeltas(assembled(), [item({ position: 'depth', depth: 99 })])
    const contents = result.messages.map((m) => m.content)
    expect(contents.indexOf('hello')).toBe(contents.indexOf('turn 1') - 1)
  })

  test('with no chat history, depth falls back to the tail rather than vanishing', () => {
    const noHistory = [
      { role: 'system', content: 'only a system prompt' },
      { role: 'user', content: 'standalone' },
    ]
    const result = applyPromptDeltas(noHistory, [item({ position: 'depth', depth: 3 })])
    expect(result.messages.at(-1)).toEqual({ role: 'system', content: 'hello' })
  })

  test('depthInsertionIndex ignores non-history messages as anchors', () => {
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'turn', __isChatHistory: true },
      { role: 'system', content: 'post' },
    ]
    // depth 0 is the end of history, NOT the end of the array.
    expect(depthInsertionIndex(messages, 0)).toBe(2)
  })

  test('world-info entries are not mistaken for chat turns', () => {
    const messages = [
      { role: 'system', content: 'lore', __isWorldInfoEntry: true },
      { role: 'user', content: 'turn', __isChatHistory: true },
    ]
    expect(depthInsertionIndex(messages, 0)).toBe(2)
  })
})

describe('prompt delta assembly', () => {
  test('disabled and blank items are not sent', () => {
    const result = applyPromptDeltas(assembled(), [
      item({ id: 'a', enabled: false }),
      item({ id: 'b', text: '   ' }),
      item({ id: 'c', text: 'sent' }),
    ])
    expect(result.messages.filter((m) => m.content === 'sent').length).toBe(1)
    expect(result.messages.length).toBe(8)
  })

  test('nothing active returns the same array instance', () => {
    const messages = assembled()
    const result = applyPromptDeltas(messages, [item({ enabled: false })])
    expect(result.messages).toBe(messages)
    expect(result.breakdown).toEqual([])
  })

  test('breakdown names every injected message and points at it', () => {
    const result = applyPromptDeltas(assembled(), [
      item({ id: 'a', label: 'Voice note', position: 'tail' }),
      item({ id: 'b', label: '', position: 'head' }),
    ])
    expect(result.breakdown.length).toBe(2)
    for (const entry of result.breakdown) {
      expect(result.messages[entry.messageIndex]).toBeDefined()
    }
    // A blank label still gets a usable name in Prompt Breakdown.
    const head = result.breakdown.find((entry) => entry.messageIndex === 0)!
    expect(head.name).toBe('Prompt delta')
  })

  test('the injected role is honoured', () => {
    const result = applyPromptDeltas(assembled(), [item({ role: 'user' })])
    expect(result.messages.at(-1).role).toBe('user')
  })

  test('original messages are forwarded by identity, not copied', () => {
    // Interceptors downstream rely on __isChatHistory surviving a round trip.
    const messages = assembled()
    const result = applyPromptDeltas(messages, [item({ position: 'head' })])
    const originalTurn = messages.find((m) => m.content === 'turn 1')!
    expect(result.messages).toContain(originalTurn)
  })

  test('several positions in one pass do not shift each other', () => {
    const result = applyPromptDeltas(assembled(), [
      item({ id: 'a', text: 'HEAD', position: 'head' }),
      item({ id: 'b', text: 'DEPTH', position: 'depth', depth: 0 }),
      item({ id: 'c', text: 'TAIL', position: 'tail' }),
    ])
    const contents = result.messages.map((m) => m.content)
    expect(contents[0]).toBe('HEAD')
    expect(contents.indexOf('DEPTH')).toBe(contents.indexOf('reply 2') + 1)
    expect(contents.at(-1)).toBe('TAIL')
  })
})

describe('library to connection resolution', () => {
  const library: PromptDelta[] = [
    { id: 'a', label: 'A', text: 'text a', position: 'tail', role: 'system', depth: 0, enabled: true },
    { id: 'b', label: 'B', text: 'text b', position: 'head', role: 'system', depth: 0, enabled: true },
    { id: 'off', label: 'Off', text: 'text off', position: 'tail', role: 'system', depth: 0, enabled: false },
    { id: 'empty', label: 'Empty', text: '   ', position: 'tail', role: 'system', depth: 0, enabled: true },
  ]

  test('a connection sends only what it selected', () => {
    const items = resolvePrompts(library, { enabled: true, active: ['a'] })
    expect(items.map((item) => item.id)).toEqual(['a'])
  })

  test('a disabled selection sends nothing even when ids are selected', () => {
    expect(resolvePrompts(library, { enabled: false, active: ['a', 'b'] })).toEqual([])
  })

  test('a library prompt switched off is skipped even if selected', () => {
    // The library switch is the author's kill switch, not the model's choice.
    const items = resolvePrompts(library, { enabled: true, active: ['a', 'off'] })
    expect(items.map((item) => item.id)).toEqual(['a'])
  })

  test('an empty prompt is skipped rather than sending whitespace', () => {
    expect(resolvePrompts(library, { enabled: true, active: ['empty'] })).toEqual([])
  })

  test('selection order does not reorder the prompt', () => {
    // Library order is the author's order; picking out of order must not
    // silently resequence the prompt the author tested.
    const items = resolvePrompts(library, { enabled: true, active: ['b', 'a'] })
    expect(items.map((item) => item.id)).toEqual(['a', 'b'])
  })

  test('an id that no longer exists in the library is ignored', () => {
    expect(resolvePrompts(library, { enabled: true, active: ['gone', 'a'] }).map((i) => i.id)).toEqual(['a'])
  })

  test('no selection at all is not an error', () => {
    expect(resolvePrompts(library, null)).toEqual([])
    expect(resolvePrompts(library, undefined)).toEqual([])
  })
})
