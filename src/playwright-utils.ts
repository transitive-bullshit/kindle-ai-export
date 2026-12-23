import type { AmazonRenderLocationMap, TocItem } from './types'
import { assert } from './utils'

export function readNavigation(raw: AmazonRenderLocationMap) {
  const locations = Array.isArray(raw.locations) ? raw.locations : []
  const units = Array.isArray(raw.navigationUnit) ? raw.navigationUnit : []
  const navigationUnit = units.flatMap((unit) => {
    const page = Number(unit?.label ?? unit?.page)
    return unit &&
      Number.isInteger(page) &&
      page > 0 &&
      Number.isFinite(unit.startPosition)
      ? [{ ...unit, page }]
      : []
  })
  if (navigationUnit.length)
    return { mode: 'page', map: { ...raw, locations, navigationUnit } }
  if (
    locations.length &&
    locations.every(
      (n, i) => Number.isFinite(n) && n >= 0 && (!i || n >= locations[i - 1]!)
    )
  ) {
    return {
      mode: 'location',
      map: {
        ...raw,
        locations,
        navigationUnit: locations.map((startPosition, i) => ({
          startPosition,
          page: i + 1,
          label: String(i + 1)
        }))
      }
    }
  }
}

export function footerPage(
  labels: string[],
  map?: AmazonRenderLocationMap,
  locationMode = false,
  printedMap?: AmazonRenderLocationMap
) {
  const pages = new Set<number>()
  const locations = new Set<number>()
  const total = map?.navigationUnit.at(-1)?.page
  const text = labels.map((label) =>
    label
      .normalize('NFKC')
      .replaceAll(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
      .replaceAll(/(\d),(?=\d{3}\b)/g, '$1')
  )
  for (const label of text) {
    for (const match of label.matchAll(/\b(?:page|pg\.?)\s*:?\s*(\d+)\b/gi))
      pages.add(Number(match[1]))
    for (const match of label.matchAll(
      /\b(?:location|loc\.?)\s*:?\s*(\d+)\b/gi
    ))
      locations.add(Number(match[1]))
  }
  if (locationMode) {
    // A location footer on the cover may become a printed page in the text.
    // Keep the checkpoint unit fixed and map the label to its page start.
    if (!locations.size && pages.size === 1 && printedMap && map) {
      const pageNumber = [...pages][0]!
      const unit = printedMap.navigationUnit.find((u) => u.page === pageNumber)
      if (!unit || !map.locations.length) return
      let lo = 0,
        hi = map.locations.length
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (map.locations[mid]! <= unit.startPosition) lo = mid + 1
        else hi = mid
      }
      return Math.max(1, lo)
    }
    const loc = [...locations][0]
    return locations.size === 1 &&
      loc !== undefined &&
      loc > 0 &&
      total !== undefined &&
      loc <= total
      ? loc
      : undefined
  }
  if (pages.size) {
    const n = [...pages][0]!
    return pages.size === 1 && n > 0 && (!total || n <= total) ? n : undefined
  }
  if (!map) return
  if (!locations.size) {
    for (const label of text) {
      const pair = label.match(/^\s*(\d+)\s*(?:\/|of)\s*(\d+)\s*$/i)
      if (
        pair &&
        Number(pair[2]) === total &&
        Number(pair[1]) > 0 &&
        Number(pair[1]) <= total
      )
        pages.add(Number(pair[1]))
    }
    return pages.size === 1 ? [...pages][0] : undefined
  }
  if (
    locations.size !== 1 ||
    text.some((s) => /\bpage\s+[ivxlcdm]+\b/i.test(s))
  )
    return
  // Kindle locations are one-based. Never treat a location number as a page.
  const loc = [...locations][0]!
  const pos = map.locations?.[loc - 1]
  if (!Number.isFinite(pos) || pos === undefined) return
  const next = map.locations[loc]
  const unit = map.navigationUnit.findLast((u) => u.startPosition <= pos)
  if (
    !unit ||
    (next !== undefined &&
      map.navigationUnit.some(
        (u) => u.startPosition > pos && u.startPosition < next
      ))
  )
    return
  return unit.page
}

/** The printed page containing a location, or the first one if it's earlier. */
export function printedPageAt(
  location: number,
  map: AmazonRenderLocationMap,
  printedMap: AmazonRenderLocationMap
): number {
  const position = map.locations[location - 1] ?? 0
  const units = printedMap.navigationUnit
  return (units.findLast((u) => u.startPosition <= position) ?? units[0]!).page
}

/** The footer's position in the unnumbered pages, such as `page vii`. */
export function frontMatterLabel(labels: string[]): string | undefined {
  return labels
    .join(' ')
    .match(/\b(?:page\s+[ivxlcdm]+|location\s+\d+)\b/i)?.[0]
    .toLowerCase()
}

export function parseTocItems(
  tocItems: TocItem[],
  { totalNumPages }: { totalNumPages: number }
): {
  firstContentPageTocItem: TocItem
  firstPostContentPageTocItem?: TocItem
} {
  // Find the first page in the TOC which contains the main book content
  // (after the title, table of contents, copyright, etc)
  const firstContentPageTocItem = tocItems.find(
    (item) => item.page !== undefined
  )
  assert(firstContentPageTocItem, 'Unable to find first valid page in TOC')

  // Try to find the first page in the TOC after the main book content
  // (e.g. acknowledgements, about the author, etc)
  const firstPostContentPageTocItem = tocItems.find((item) => {
    if (item.page === undefined) return false
    if (item === firstContentPageTocItem) return false

    const percentage = item.page / totalNumPages
    if (percentage < 0.9) return false

    // (epilogue purposefully shortened here)
    if (/^epilog/i.test(item.label)) return false

    // heuristics for detecting post-book sections
    if (/acknowledgements/i.test(item.label)) return true
    if (/^discover more$/i.test(item.label)) return true
    if (/^extras$/i.test(item.label)) return true
    if (/about the author/i.test(item.label)) return true
    if (/meet the author/i.test(item.label)) return true
    if (/^also by /i.test(item.label)) return true
    if (/^copyright$/i.test(item.label)) return true
    if (/ teaser$/i.test(item.label)) return true
    if (/ preview$/i.test(item.label)) return true
    if (/^excerpt from/i.test(item.label)) return true
    if (/^excerpt:/i.test(item.label)) return true
    if (/^cast of characters$/i.test(item.label)) return true
    if (/^timeline$/i.test(item.label)) return true
    if (/^other titles/i.test(item.label)) return true
    if (/^other books/i.test(item.label)) return true
    if (/^other works/i.test(item.label)) return true
    if (/^newsletter/i.test(item.label)) return true

    return false
  })

  return {
    firstContentPageTocItem,
    firstPostContentPageTocItem
  }
}
