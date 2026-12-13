import { describe, expect, it } from 'vitest'

import { contactTilesCss } from '../src/react.js'

// Each colour variable falls back to Color Theory's token, and then to the old fixed default.
const MAP: Record<string, [string, string]> = {
  '--ct-fg': ['--palette-text', '#1a1a1a'],
  '--ct-bg': ['--palette-surface', '#fff'],
  '--ct-muted': ['--palette-text-muted', '#4a4a4a'],
  '--ct-line': ['--palette-text-muted', '#6b6b6b'],
  '--ct-accent': ['--palette-button', '#0b57d0'],
  '--ct-accent-fg': ['--palette-on-button', '#fff'],
  '--ct-tile': ['--palette-surface-sunken', '#f4f4f2'],
  '--ct-err': ['--palette-error-text', '#b00020'],
}

describe('theme tokens', () => {
  it.each(Object.entries(MAP))('%s falls back to %s, then to its old default', (name, [token, old]) => {
    expect(contactTilesCss).toContain(`${name}:var(${token},${old});`)
  })
  it('sets no colour variable to a bare literal', () => {
    const rule = contactTilesCss.slice(contactTilesCss.indexOf('.ct{') + 4, contactTilesCss.indexOf('font:inherit'))
    const decls = rule.split(';').filter(Boolean)
    expect(decls).toHaveLength(Object.keys(MAP).length)
    for (const d of decls) expect(d).toMatch(/^--ct-[a-z-]+:var\(--palette-/)
  })
})
