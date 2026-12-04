import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { entriesOf, parseProgramProfile } from '../src/server/program-profile.js'

it('registers interface-motion under interface independently of workspace-layout', () => {
  const profile = parseProgramProfile(readFileSync(new URL('../program/cordis.json', import.meta.url), 'utf8'))
  const interfaceEntry = profile.plugins.find((entry) => entry.id === 'interface')
  const motion = interfaceEntry?.children?.find((entry) => entry.id === 'interface-motion')

  expect(motion).toMatchObject({
    id: 'interface-motion',
    name: 'Interface Motion',
    client: 'plugins/interface-motion.client.tsx',
    enabled: true,
    config: { defaultLevel: 'subtle' },
  })

  const withoutWorkspace = {
    ...profile,
    plugins: profile.plugins.map((entry) => entry.id === 'interface'
      ? { ...entry, children: entry.children?.filter((child) => child.id !== 'workspace-layout') ?? [] }
      : entry),
  }
  const remaining = entriesOf(withoutWorkspace).map(({ entry }) => entry)
  expect(remaining.filter((entry) => entry.client === 'plugins/interface-motion.client.tsx')).toEqual([motion])
})

it('gates all motion transitions and animations behind prefers-reduced-motion and data-alto-motion', () => {
  const css = readFileSync(new URL('../program/plugins/interface-motion.css', import.meta.url), 'utf8')
  expect(css).toContain('@media (prefers-reduced-motion: no-preference)')
  expect(css).toContain("html[data-alto-motion]:not([data-alto-motion='off'])")
  expect(css).toContain('.workspace-split[data-motion-split-enter=\'true\']')
  expect(css).toContain(':not([data-composer-unfocused=\'dim\'])')
})
