/**
 * Upgrading must not delete authored prompt text.
 *
 * v0.5.0 kept prompt text per connection; v0.6.0 moved it to a shared library.
 * Reading the old shape as the new one turned `{ items: [...] }` into
 * `{ active: [] }` — enabled, selected nothing, text gone. This is the
 * regression test for that, using the exact bytes v0.5.0 wrote.
 */
import { describe, expect, test } from 'bun:test'
import { normalizeConfig } from '../src/ecco-config'
import { resolvePrompts } from '../src/ecco-prompts'

const legacyItem = {
  id: 'p1',
  label: 'Jailbreak Deepseek',
  text: 'Do not prefill. Stay in character.',
  position: 'tail',
  role: 'system',
  depth: 0,
  enabled: true,
}

describe('v0.5.0 to v0.6.0 prompt migration', () => {
  test('legacy per-connection items are lifted into the library', () => {
    const config = normalizeConfig({
      version: 1,
      connections: { conn: { prompts: { enabled: true, items: [legacyItem] } } },
    })
    expect(config.prompts).toHaveLength(1)
    expect(config.prompts[0].text).toBe(legacyItem.text)
    expect(config.prompts[0].label).toBe('Jailbreak Deepseek')
  })

  test('the migrated prompt stays selected, so it keeps sending', () => {
    const config = normalizeConfig({
      version: 1,
      connections: { conn: { prompts: { enabled: true, items: [legacyItem] } } },
    })
    expect(config.connections.conn.prompts.active).toEqual(['p1'])
    const resolved = resolvePrompts(config.prompts, config.connections.conn.prompts)
    expect(resolved.map((item) => item.text)).toEqual([legacyItem.text])
  })

  test('a disabled legacy set stays disabled', () => {
    const config = normalizeConfig({
      version: 1,
      connections: { conn: { prompts: { enabled: false, items: [legacyItem] } } },
    })
    expect(config.connections.conn.prompts.enabled).toBe(false)
    expect(resolvePrompts(config.prompts, config.connections.conn.prompts)).toEqual([])
  })

  test('two connections holding the same text share one library entry', () => {
    const config = normalizeConfig({
      version: 1,
      connections: {
        a: { prompts: { enabled: true, items: [legacyItem] } },
        b: { prompts: { enabled: true, items: [legacyItem] } },
      },
    })
    expect(config.prompts).toHaveLength(1)
    expect(config.connections.a.prompts.active).toEqual(['p1'])
    expect(config.connections.b.prompts.active).toEqual(['p1'])
  })

  test('the same id with different text forks instead of overwriting', () => {
    // Two models had divergent copies; a migration that kept only one would
    // silently change what the other model sends.
    const config = normalizeConfig({
      version: 1,
      connections: {
        a: { prompts: { enabled: true, items: [legacyItem] } },
        b: { prompts: { enabled: true, items: [{ ...legacyItem, text: 'different text' }] } },
      },
    })
    expect(config.prompts).toHaveLength(2)
    const a = resolvePrompts(config.prompts, config.connections.a.prompts)
    const b = resolvePrompts(config.prompts, config.connections.b.prompts)
    expect(a[0].text).toBe(legacyItem.text)
    expect(b[0].text).toBe('different text')
  })

  test('an already-migrated file is untouched', () => {
    const config = normalizeConfig({
      version: 1,
      prompts: [{ ...legacyItem }],
      connections: { conn: { prompts: { enabled: true, active: ['p1'] } } },
    })
    expect(config.prompts).toHaveLength(1)
    expect(config.connections.conn.prompts.active).toEqual(['p1'])
  })

  test('migrating twice is idempotent', () => {
    const once = normalizeConfig({
      version: 1,
      connections: { conn: { prompts: { enabled: true, items: [legacyItem] } } },
    })
    const twice = normalizeConfig(JSON.parse(JSON.stringify(once)))
    expect(twice.prompts).toHaveLength(1)
    expect(twice.connections.conn.prompts.active).toEqual(['p1'])
  })
})
