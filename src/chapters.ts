import type { ContentChunk, TocItem } from './types'

/**
 * Splits the book's content into one entry per TOC item. The last item runs to
 * the end of the content.
 */
export function splitChapters(
  toc: TocItem[],
  content: ContentChunk[]
): Array<{ tocItem: TocItem; chunks: ContentChunk[] }> {
  const tocItems = toc.filter((tocItem) => tocItem.page !== undefined)
  let index = 0

  return tocItems.flatMap((tocItem, i) => {
    // Everything has been assigned, so this item is past the exported pages.
    if (index >= content.length) return []

    const nextPage = tocItems[i + 1]?.page
    const found =
      nextPage === undefined
        ? -1
        : content.findIndex((chunk) => chunk.page >= nextPage)
    const nextIndex = found === -1 ? content.length : found
    if (nextIndex < index) return []

    const chunks = content.slice(index, nextIndex)
    index = nextIndex
    return [{ tocItem, chunks }]
  })
}

/** Splits text into parts of at most `maxLength`, at sentence ends if possible. */
export function splitText(text: string, maxLength: number): string[] {
  const parts: string[] = []

  while (text.length > maxLength) {
    let end = text.lastIndexOf('. ', maxLength - 1) + 1
    if (end <= 0) end = text.lastIndexOf(' ', maxLength)
    if (end <= 0) end = maxLength

    parts.push(text.slice(0, end))
    text = text.slice(end).trimStart()
  }

  return [...parts, text]
}
