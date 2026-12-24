import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { create } from 'tar'
import { expect, test } from 'vitest'

import {
  footerPage,
  frontMatterLabel,
  printedPageAt,
  readNavigation
} from './playwright-utils'
import { extractTar, normalizeAuthors } from './utils'

const unit = (startPosition: number, label: string) =>
  ({ startPosition, label }) as any
const locations = [0, 10, 20, 30, 40]

test('page labels skip roman numerals', () => {
  const nav = readNavigation({
    locations,
    navigationUnit: [unit(0, 'i'), unit(10, '1'), unit(30, '2')]
  })!
  expect(nav.mode).toBe('page')
  expect(nav.map.navigationUnit.map((u) => u.page)).toEqual([1, 2])
  expect(footerPage(['Page 2 of 2'], nav.map)).toBe(2)
  expect(footerPage(['Page ii of 2'], nav.map)).toBeUndefined()
  expect(footerPage(['Location 3 of 5'], nav.map)).toBe(1)
  expect(footerPage(['Page 1 of 2', 'Page 2 of 2'], nav.map)).toBeUndefined()
})

test('frontMatterLabel', () => {
  expect(frontMatterLabel(['Page vii of 183'])).toBe('page vii')
  expect(frontMatterLabel(['Location 3 of 500'])).toBe('location 3')
  expect(frontMatterLabel(['Page 7 of 183'])).toBeUndefined()
})

test('books without page labels use locations', () => {
  const nav = readNavigation({ locations, navigationUnit: [] })!
  expect(nav.mode).toBe('location')
  expect(footerPage(['Location 4 of 5'], nav.map, true)).toBe(4)
})

test('printedPageAt', () => {
  const map = readNavigation({ locations, navigationUnit: [] })!.map
  const printed = readNavigation({
    locations,
    navigationUnit: [unit(10, '1'), unit(30, '2')]
  })!.map
  expect([1, 2, 3, 4, 5].map((n) => printedPageAt(n, map, printed))).toEqual([
    1, 1, 1, 2, 2
  ])
})

test('normalizeAuthors keeps every author', () => {
  const authors = ['John Adams', 'Jane Smith']
  expect(normalizeAuthors(['Adams, John', 'Smith, Jane'])).toEqual(authors)
  expect(normalizeAuthors(['Adams, John:Smith, Jane:'])).toEqual(authors)
})

test.each([false, true])('extractTar (gzip: %s)', async (gzip) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kindle-ai-export-'))
  try {
    await fs.writeFile(path.join(dir, 'toc.json'), '[]')
    const file = path.join(dir, 'render.tar')
    await create({ file, cwd: dir, gzip }, ['toc.json'])

    const out = path.join(dir, 'out')
    await fs.mkdir(out)
    await extractTar(await fs.readFile(file), out)
    expect(await fs.readFile(path.join(out, 'toc.json'), 'utf8')).toBe('[]')
  } finally {
    await fs.rm(dir, { recursive: true })
  }
})
