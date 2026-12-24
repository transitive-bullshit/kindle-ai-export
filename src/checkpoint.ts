import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import sharp from 'sharp'

import { getEnv, readJsonFile } from './utils'

export type SavedScreen = {
  index: number
  page: number
  screenshot: string
  digest: string
}
type Checkpoint = {
  finished?: boolean
  key: string
  complete: boolean
  screens: SavedScreen[]
}

export async function saveJson(file: string, value: unknown) {
  await fs.writeFile(file + '.tmp', JSON.stringify(value, null, 2))
  await fs.rename(file + '.tmp', file)
}

export function digest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function isBlank(bytes: Buffer) {
  // Decode the entire image. Uniform pages can be intentional separators.
  const pixels = await sharp(bytes, { failOn: 'warning' })
    .flatten({ background: 'white' })
    .greyscale()
    .raw()
    .toBuffer()
  let min = 255,
    max = 0
  for (const pixel of pixels) {
    min = Math.min(min, pixel)
    max = Math.max(max, pixel)
    if (max - min > 8) return false
  }
  return true
}

export async function resumePrefix(
  file: string,
  key: string,
  start: number,
  end: number,
  filename: (index: number, page: number) => string,
  locationMode = false,
  onResume?: (n: number) => void
) {
  const keep: SavedScreen[] = []
  if (getEnv('FRESH') === '1') return keep
  let state: Checkpoint
  try {
    state = await readJsonFile<Checkpoint>(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return keep
    throw err
  }
  if (
    !state ||
    state.key !== key ||
    state.complete ||
    state.finished ||
    !Array.isArray(state.screens)
  )
    return keep
  let last = start
  for (const item of state.screens) {
    if (
      !item ||
      item.index !== keep.length ||
      !Number.isInteger(item.page) ||
      item.page < start ||
      item.page > end ||
      (!locationMode && !keep.length && item.page !== start) ||
      item.screenshot !== filename(item.index, item.page)
    )
      break
    try {
      if (digest(await fs.readFile(item.screenshot)) !== item.digest) break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break
      throw err
    }
    keep.push(item)
    last = item.page
  }
  if (locationMode) {
    onResume?.(last)
    while (keep.length && keep.at(-1)?.page === last) keep.pop()
    return keep
  }
  // Rewind across gaps and out-of-order labels until the retained
  // prefix ends exactly one page before the first screen to replay.
  const peaks: number[] = []
  for (const item of keep)
    peaks.push(Math.max(peaks.at(-1) ?? start, item.page))
  while (keep.length) {
    const removed = keep.pop()!
    last = Math.min(last, removed.page)
    if (
      keep.at(-1)?.page === last - 1 &&
      peaks[keep.length - 1] === last - 1 &&
      removed.page === last
    )
      break
  }
  return keep
}

export async function audit(
  screens: SavedScreen[],
  start: number,
  end: number,
  locationMode = false
) {
  const covered = new Set<number>()
  const blankScreens: string[] = [],
    invalidScreens: string[] = [],
    missingPages: number[] = []
  for (const item of screens) {
    try {
      const data = await fs.readFile(item.screenshot)
      if (digest(data) !== item.digest) throw new Error('Changed file')
      if (await isBlank(data)) blankScreens.push(item.screenshot)
      covered.add(item.page)
    } catch {
      invalidScreens.push(item.screenshot)
    }
  }
  if (!locationMode)
    for (let n = start; n <= end; n++) if (!covered.has(n)) missingPages.push(n)
  return {
    start,
    end,
    screens: screens.length,
    unit: locationMode ? 'location' : 'page',
    coverageChecked: !locationMode,
    coveredPages: covered.size,
    missingPages,
    invalidScreens,
    blankScreens,
    complete:
      !locationMode && missingPages.length === 0 && invalidScreens.length === 0
  }
}

export async function backupExport(dir: string) {
  const pages = path.join(dir, 'pages')
  const metadata = path.join(dir, 'metadata.json')
  const hasMetadata = await fs.stat(metadata).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false
      throw err
    }
  )
  if (!hasMetadata && !(await fs.readdir(pages)).length) return
  const backup = await fs.mkdtemp(path.join(dir, 'backup-'))
  if (hasMetadata)
    await fs.copyFile(metadata, path.join(backup, 'metadata.json'))
  for (const name of ['checkpoint.json', 'verification.json']) {
    try {
      await fs.copyFile(path.join(dir, name), path.join(backup, name))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  // Keep old-layout images separate when the new run needs fewer screens.
  await fs.rename(pages, path.join(backup, 'pages'))
  await fs.mkdir(pages, { recursive: true })
  console.warn('Previous export archived in', backup)
}
