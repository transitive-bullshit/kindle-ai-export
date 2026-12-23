import { expect, test } from 'vitest'

import { splitChapters, splitText } from './chapters'

const toc = (...pages: number[]) =>
  pages.map((page, i) => ({ label: `Ch${i}`, positionId: i, page, depth: 0 }))
const content = (...pages: number[]) =>
  pages.map((page, index) => ({ index, page, text: '', screenshot: '' }))
const pagesOf = (chapters: ReturnType<typeof splitChapters>) =>
  chapters.map(({ chunks }) => chunks.map((chunk) => chunk.page))

test('includes the last chapter', () => {
  expect(pagesOf(splitChapters(toc(1, 2, 3), content(1, 2, 3, 4)))).toEqual([
    [1],
    [2],
    [3, 4]
  ])
})

test('keeps the end of the content when later TOC items were not exported', () => {
  expect(pagesOf(splitChapters(toc(1, 3, 9, 10), content(1, 2, 3, 4)))).toEqual(
    [
      [1, 2],
      [3, 4]
    ]
  )
})

test('keeps headings which share a page', () => {
  expect(pagesOf(splitChapters(toc(1, 1, 2), content(1, 2)))).toEqual([
    [],
    [1],
    [2]
  ])
})

test('splitText respects the limit without losing words', () => {
  expect(splitText('One two. Three four.', 12)).toEqual([
    'One two.',
    'Three four.'
  ])
  expect(splitText('abcdef', 4)).toEqual(['abcd', 'ef'])
  expect(splitText('short', 12)).toEqual(['short'])
})
