import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeEach, expect, test } from 'vitest'

import { audit, digest, isBlank, resumePrefix, saveJson } from './checkpoint'

let dir: string
const filename = (index: number, page: number) =>
  path.join(dir, `${index}-${page}.png`)

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kindle-ai-export-'))
})
afterEach(() => fs.rm(dir, { recursive: true }))

async function saveScreens(pages: number[]) {
  const screens = await Promise.all(
    pages.map(async (page, index) => {
      const image = await sharp({
        create: { width: 4, height: 4, channels: 3, background: 'white' }
      })
        .composite([
          {
            input: Buffer.from([index, 0, 0]),
            raw: { width: 1, height: 1, channels: 3 },
            left: 0,
            top: 0
          }
        ])
        .png()
        .toBuffer()
      const screenshot = filename(index, page)
      await fs.writeFile(screenshot, image)
      return { index, page, screenshot, digest: digest(image) }
    })
  )
  const file = path.join(dir, 'checkpoint.json')
  await saveJson(file, { key: 'key', complete: false, screens })
  return { file, screens }
}

test.each([
  { saved: [1, 2, 3, 4], kept: [1, 2, 3] },
  { saved: [1, 1, 2, 2, 3], kept: [1, 1, 2, 2] },
  { saved: [1, 1], kept: [] }
])('resumes $saved from $kept', async ({ saved, kept }) => {
  const { file } = await saveScreens(saved)
  const screens = await resumePrefix(file, 'key', 1, 9, filename)
  expect(screens.map((screen) => screen.page)).toEqual(kept)
})

test('replays from the first changed image', async () => {
  const { file } = await saveScreens([1, 2, 3, 4])
  await fs.writeFile(filename(2, 3), 'changed')
  const screens = await resumePrefix(file, 'key', 1, 9, filename)
  expect(screens.map((screen) => screen.page)).toEqual([1])
})

test('ignores a checkpoint for different settings', async () => {
  const { file } = await saveScreens([1, 2])
  expect(await resumePrefix(file, 'other', 1, 9, filename)).toEqual([])
})

test('audit reports missing pages and changed files', async () => {
  const { screens } = await saveScreens([1, 2, 4])
  expect((await audit(screens, 1, 4)).missingPages).toEqual([3])

  await fs.writeFile(filename(1, 2), 'changed')
  const report = await audit(screens, 1, 4)
  expect(report.invalidScreens).toEqual([filename(1, 2)])
  expect(report.complete).toBe(false)
})

test('isBlank', async () => {
  const { screens } = await saveScreens([1])
  expect(await isBlank(await fs.readFile(screens[0]!.screenshot))).toBe(false)

  const blank = await sharp({
    create: { width: 4, height: 4, channels: 3, background: 'white' }
  })
    .png()
    .toBuffer()
  expect(await isBlank(blank)).toBe(true)
})
