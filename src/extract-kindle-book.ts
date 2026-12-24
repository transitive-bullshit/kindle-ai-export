import 'dotenv/config'

import fs from 'node:fs/promises'
import path from 'node:path'

import type { SetRequired } from 'type-fest'
import { input } from '@inquirer/prompts'
import delay from 'delay'
import pRace from 'p-race'
import { chromium } from 'patchright'
import sharp from 'sharp'

import type {
  AmazonBookMeta,
  AmazonRenderLocationMap,
  AmazonRenderToc,
  AmazonRenderTocItem,
  BookMetadata,
  TocItem
} from './types'
import {
  audit,
  backupExport,
  digest,
  isBlank,
  resumePrefix,
  saveJson
} from './checkpoint'
import {
  footerPage,
  frontMatterLabel,
  parseTocItems,
  printedPageAt,
  readNavigation
} from './playwright-utils'
import {
  assert,
  extractTar,
  getEnv,
  hashObject,
  normalizeAuthors,
  normalizeBookMetadata,
  parseJsonpResponse,
  tryReadJsonFile
} from './utils'

// Block amazon analytics requests
// (not strictly necessary, but adblockers do this by default anyway and it
// makes the script run a bit faster)
const urlRegexBlacklist = [
  /unagi-\w+\.amazon\.com/i, // 'unagi-na.amazon.com'
  /m\.media-amazon\.com.*\/showads/i,
  /fls-na\.amazon\.com.*\/remote-weblab-triggers/i
]

async function main() {
  const asin = getEnv('ASIN')
  const amazonEmail = getEnv('AMAZON_EMAIL')
  const amazonPassword = getEnv('AMAZON_PASSWORD')
  assert(asin, 'ASIN is required')
  assert(amazonEmail, 'AMAZON_EMAIL is required')
  assert(amazonPassword, 'AMAZON_PASSWORD is required')
  const asinL = asin.toLowerCase()

  const outDir = path.join('out', asin)
  let revision = ''
  let renderBookMetadata: any
  const userDataDir = path.join(outDir, 'data')
  const pageScreenshotsDir = path.join(outDir, 'pages')
  const metadataPath = path.join(outDir, 'metadata.json')
  await fs.mkdir(userDataDir, { recursive: true })
  await fs.mkdir(pageScreenshotsDir, { recursive: true })

  const krRendererMainImageSelector = '#kr-renderer .kg-full-page-img img'
  const bookReaderUrl = `https://read.amazon.com/?asin=${asin}`

  const result: SetRequired<Partial<BookMetadata>, 'pages' | 'nav'> = {
    pages: [],
    // locationMap: { locations: [], navigationUnit: [] },
    nav: {
      startPosition: -1,
      endPosition: -1,
      startContentPosition: -1,
      startContentPage: -1,
      endContentPosition: -1,
      endContentPage: -1,
      totalNumPages: -1,
      totalNumContentPages: -1
    }
  }

  // Approximate a 2:3 page after the reader margins and toolbar.
  const viewport = readerViewport(getEnv('KINDLE_VIEWPORT'))

  // Stop Chrome offering to save the Amazon password, which covers the reader
  const preferencesPath = path.join(userDataDir, 'Default', 'Preferences')
  const preferences =
    await tryReadJsonFile<Record<string, unknown>>(preferencesPath)
  if (preferences?.credentials_enable_service !== false) {
    await fs.mkdir(path.dirname(preferencesPath), { recursive: true })
    await saveJson(preferencesPath, {
      ...preferences,
      credentials_enable_service: false
    })
  }

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: 'chrome',
    // Keep the reader's API calls on the network path we can observe
    serviceWorkers: 'block',
    args: [
      // hide chrome's crash restore popup
      '--hide-crash-restore-bubble',
      // Chrome only honours the last `--disable-features`, so keep these in one:
      // passkey popups, and 1GB temp dirs on each run
      '--disable-features=WebAuthn,MacAppCodeSignClone'
    ],
    ignoreDefaultArgs: [
      // disable chrome's default automation detection flag
      '--enable-automation',
      // adding this cause chrome shows a weird admin popup without it
      '--no-sandbox',
      // adding this cause chrome shows a weird admin popup without it
      '--disable-blink-features=AutomationControlled'
    ],
    // bypass amazon's default content security policy which allows us to inject
    // our own scripts into the page
    bypassCSP: true,
    deviceScaleFactor: 2,
    viewport: { width: 1280, height: 720 }
  })

  try {
    const page = context.pages()[0] ?? (await context.newPage())

    let locationMode = false
    let printedMap: AmazonRenderLocationMap | undefined
    let fallbackMap: AmazonRenderLocationMap | undefined
    let pendingToc: AmazonRenderToc | undefined
    let mapFields = 'no location map received'
    /** Returns true if it could only go to the printed page near a location. */
    async function goToPage(pageNumber: number, restoring = false) {
      const unit = locationMode ? 'location' : 'page'
      let byPage = false
      const items = page.locator(
        'ion-item:visible, [role="menuitem"]:visible, ion-popover button:visible, ion-popover ion-button:visible, [role="listitem"]:visible'
      )
      const pageLabel = /go\s*to\s+(?:a\s+)?page/i
      let label = locationMode
        ? /go\s*to\s+(?:a\s+)?(?:location|loc\b)/i
        : pageLabel
      let exact = items.filter({ hasText: label }).first()
      const generic = items.filter({ hasText: /^\s*go\s*to[.…\s]*$/i }).first()
      const dialog = page.locator(
        'ion-modal:visible, [role="dialog"]:visible, ion-alert:visible'
      )
      const field = dialog.locator('input:visible').first()
      let labels: string[] = []
      try {
        await page
          .locator('#reader-header')
          .hover({ force: true, timeout: 3000 })
        await page
          .locator('[aria-label="Reader menu"]:visible')
          .first()
          .click({ timeout: 4000 })
        await items
          .first()
          .waitFor({ timeout: 3000 })
          .catch(() => {})
        await delay(350)
        labels = (await items.allInnerTexts())
          .map((x) => x.trim())
          .filter(Boolean)
          .slice(0, 15)
        // Some books show locations on the cover but only offer 'Go to Page'
        const pageEntry = items.filter({ hasText: pageLabel }).first()
        if (
          locationMode &&
          printedMap &&
          !(await exact.isVisible()) &&
          (await pageEntry.isVisible())
        ) {
          byPage = true
          label = pageLabel
          exact = pageEntry
        }
        const entry = (await exact.isVisible())
          ? exact
          : (await generic.isVisible())
            ? generic
            : page.getByText(label).filter({ visible: true }).first()
        await entry.click({ timeout: 3000 })
        if (
          entry === generic &&
          !(await field.isVisible()) &&
          (await exact.isVisible())
        )
          await exact.click({ timeout: 3000 })
        await field.waitFor({ timeout: 3500 })
        const hint = [
          await field.getAttribute('placeholder'),
          await field.getAttribute('aria-label')
        ].join(' ')
        if (
          locationMode && !byPage
            ? /\bpage\b/i.test(hint)
            : /\blocation\b/i.test(hint)
        )
          throw new Error('Unexpected input: ' + hint)
        const number = byPage
          ? printedPageAt(pageNumber, result.locationMap!, printedMap!)
          : pageNumber
        await field.fill(String(number), { timeout: 3000 })
        const go = dialog
          .locator('[item-i-d="go-to-modal-go-button"]:visible')
          .first()
        if (await go.isVisible()) await go.click({ timeout: 3000 })
        else
          await dialog
            .getByRole('button', { name: /^go$/i })
            .first()
            .click({ timeout: 3000 })
      } catch (err) {
        if (restoring || !process.stdin.isTTY) throw err
        console.warn('Reader menu entries:', labels)
        await input({
          message:
            'In Kindle, close any open menu and navigate to ' +
            unit +
            ' ' +
            pageNumber +
            '. Press Enter here when ready.'
        })
        byPage = false
      }
      await delay(500)
      return byPage
    }
    let restorePosition: (() => Promise<void>) | undefined
    try {
      await page.route('**/*', async (route) => {
        const urlString = route.request().url()
        for (const regex of urlRegexBlacklist) {
          if (regex.test(urlString)) {
            return route.abort()
          }
        }

        return route.continue()
      })

      // Set DEBUG_NETWORK=1 to dump every response the page sees, which is the
      // only reliable way to tell whether the book metadata requests are being
      // made at all.
      const debugNetwork = !!getEnv('DEBUG_NETWORK')

      page.on('response', async (response) => {
        try {
          const status = response.status()
          if (debugNetwork) {
            console.warn('[net]', status, response.url().slice(0, 200))
          }

          if (status !== 200) {
            return
          }

          const url = new URL(response.url())
          if (url.pathname.endsWith('YJmetadata.jsonp')) {
            const body = await response.text()
            const metadata = parseJsonpResponse<any>(body)
            if (metadata.asin !== asin) return

            delete metadata.cpr
            if (Array.isArray(metadata.authorsList)) {
              metadata.authorsList = normalizeAuthors(metadata.authorsList)
            }

            if (!result.meta) {
              console.warn('book meta', metadata)
              result.meta = metadata
            }
          } else if (
            url.hostname === 'read.amazon.com' &&
            url.searchParams.get('asin')?.toLowerCase() === asinL
          ) {
            if (url.pathname === '/service/mobile/reader/startReading') {
              const body: any = await response.json()
              delete body.karamelToken
              delete body.metadataUrl
              delete body.YJFormatVersion
              if (!result.info) {
                console.warn('book info', body)
              }
              result.info = body
            } else if (url.pathname === '/renderer/render') {
              // TODO: these TAR files have some useful metadata that we could use...
              const params = Object.fromEntries(url.searchParams.entries())
              if (params.revision) revision = params.revision
              const hash = hashObject(params)
              const renderDir = path.join(userDataDir, 'render', hash)
              await fs.mkdir(renderDir, { recursive: true })
              const body = await response.body()
              await extractTar(body, renderDir)
              const { startingPosition, skipPageCount, numPage } = params
              if (debugNetwork)
                console.log('RENDER TAR', renderDir, {
                  startingPosition,
                  skipPageCount,
                  numPage
                })

              const locationMap =
                await tryReadJsonFile<AmazonRenderLocationMap>(
                  path.join(renderDir, 'location_map.json')
                )
              if (locationMap) {
                mapFields = Object.keys(locationMap).join(', ')
                const parsed = readNavigation(locationMap)
                if (parsed?.mode === 'page') {
                  if (
                    !printedMap ||
                    parsed.map.navigationUnit.length >=
                      printedMap.navigationUnit.length
                  )
                    printedMap = parsed.map
                  if (!locationMode) result.locationMap = printedMap
                } else if (parsed?.mode === 'location') fallbackMap = parsed.map
              }

              const metadata = await tryReadJsonFile<any>(
                path.join(renderDir, 'metadata.json')
              )
              if (metadata) {
                result.nav.startPosition = metadata.firstPositionId
                result.nav.endPosition = metadata.lastPositionId

                // These TARs carry enough book metadata to stand in for
                // `YJmetadata.jsonp` if we never observe it.
                if (!renderBookMetadata && metadata.bookTitle) {
                  renderBookMetadata = metadata
                }
              }

              const rawToc = await tryReadJsonFile<AmazonRenderToc>(
                path.join(renderDir, 'toc.json')
              )
              if (Array.isArray(rawToc) && rawToc.length) pendingToc = rawToc

              // TODO: `page_data_0_5.json` has start/end/words for each page in this render batch
            }
          }
        } catch (err) {
          // These run against live network responses, whose bodies can vanish out
          // from under us mid-navigation. Log it instead of silently dropping
          // metadata that we assert on later.
          console.warn('error handling response', response.url(), err)
        }
      })

      const capturedBlobs = new Map<
        string,
        {
          type: string
          base64: string
        }
      >()

      await page.exposeFunction('nodeLog', (...args: any[]) => {
        console.error('[page]', ...args)
      })

      await page.exposeBinding('captureBlob', (_source, url, payload) => {
        capturedBlobs.set(url, payload)
      })

      await context.addInitScript(() => {
        const origCreateObjectURL = URL.createObjectURL.bind(URL)
        URL.createObjectURL = function (blob: Blob) {
          // TODO: filter for image/png blobs? since those are the only ones we're using
          // (haven't found this to be an issue in practice)
          const type = blob.type || 'application/octet-stream'
          const url = origCreateObjectURL(blob)
          // nodeLog('createObjectURL', url, type, blob.size)

          // Snapshot blob bytes immediately because kindle's renderer revokes
          // them immediately after they're used.
          ;(async () => {
            const buf = await blob.arrayBuffer()
            // store raw base64 (not data URL) to keep payload small
            let binary = ''
            const bytes = new Uint8Array(buf)
            for (const byte of bytes) {
              // eslint-disable-next-line unicorn/prefer-code-point
              binary += String.fromCharCode(byte)
            }

            const base64 = btoa(binary)

            // @ts-expect-error captureBlob
            captureBlob(url, { type, base64 })
          })()

          return url
        }
      })

      // Try going directly to the book reader page if we're already authenticated.
      // Otherwise wait for the signin page to load.
      await Promise.any([
        page.goto(bookReaderUrl, { timeout: 30_000 }),
        page.waitForURL('**/ap/signin', { timeout: 30_000 })
      ])

      // If we're on the signin page, start the authentication flow.
      if (/\/ap\/signin/g.test(new URL(page.url()).pathname)) {
        await page.locator('input[type="email"]').fill(amazonEmail)
        await page.locator('input[type="submit"]').click()

        await page.locator('input[type="password"]').fill(amazonPassword)
        // await page.locator('input[type="checkbox"]').click()
        await page.locator('#signInSubmit').click()

        if (!/\/kindle-library/g.test(new URL(page.url()).pathname)) {
          const code = await promptWithoutLogNoise('2-factor auth code?')

          // Only enter 2-factor auth code if needed
          if (code) {
            await page.locator('input[type="tel"]').fill(code)
            await page
              .locator(
                'input[type="submit"][aria-labelledby="cvf-submit-otp-button-announce"]'
              )
              .click()
          }
        }

        if (!page.url().includes(bookReaderUrl)) {
          await page.goto(bookReaderUrl)
        }
      }

      async function updateSettings() {
        console.log('Looking for Reader settings button')
        const settingsButton = page
          .locator(
            'ion-button[aria-label="Reader settings"], ' +
              'button[aria-label="Reader settings"]'
          )
          .first()
        await settingsButton.waitFor({ timeout: 30_000 })
        console.log('Clicking Reader settings')
        await settingsButton.click()
        await delay(500)

        // Change font to Amazon Ember
        // My hypothesis is that this font will be easier for OCR to transcribe...
        // TODO: evaluate different fonts & settings
        console.log('Changing font to Amazon Ember')
        await page.locator('#AmazonEmber').click()
        await delay(200)

        // Change layout to single column
        console.log('Changing to single column layout')
        await page
          .locator('[role="radiogroup"][aria-label$=" columns"]', {
            hasText: 'Single Column'
          })
          .click()
        await delay(200)

        console.log('Closing settings')
        await settingsButton.click()
        await delay(500)
      }

      const image = page.locator(krRendererMainImageSelector)
      function imageChangedFrom(src: string | null) {
        return page
          .locator(`${krRendererMainImageSelector}[src]:not([src="${src}"])`)
          .waitFor({ state: 'attached', timeout: 10_000 })
          .then(
            () => true,
            () => false
          )
      }

      let footerLabels: string[] = []
      async function getPageNav() {
        footerLabels = await page
          .locator(
            'ion-footer:visible, ion-footer ion-title:visible, ion-footer [aria-label]:visible, #reader-footer:visible, footer:visible'
          )
          .evaluateAll((nodes) => {
            const labels = new Set<string>()
            for (const node of nodes) {
              for (const value of [
                // `innerText` skips hidden labels, unlike `textContent`
                // eslint-disable-next-line unicorn/prefer-dom-node-text-content
                (node as any).innerText as string | undefined,
                node.getAttribute('aria-label'),
                node.getAttribute('title')
              ]) {
                const label = value?.replaceAll(/\s+/g, ' ').trim()
                if (label) labels.add(label)
              }
            }
            return Array.from(labels)
          })
        return {
          page: footerPage(
            footerLabels,
            result.locationMap,
            locationMode,
            printedMap
          )
        }
      }

      /** Goes to a page or location, or the nearest screen before it. */
      async function goTo(target: number, restoring = false) {
        const oldSrc = await image.getAttribute('src')
        if (!(await goToPage(target, restoring))) return
        // The cover and front matter come before the first printed page
        await imageChangedFrom(oldSrc)
        for (let i = 0; i < 100; i++) {
          // The footer can lag behind the image
          await delay(300)
          const nav = await getPageNav()
          if (nav.page !== undefined && nav.page <= target) return
          const src = await image.getAttribute('src')
          await page
            .locator('.kr-chevron-container-left')
            .click({ timeout: 5000 })
          if (!(await imageChangedFrom(src))) break
        }
        throw new Error(`Could not go back to location ${target}`)
      }

      async function ensureFixedHeaderUI() {
        await page.locator('.top-chrome').evaluate((el) => {
          el.style.transition = 'none'
          el.style.transform = 'none'
        })
      }

      async function dismissPossibleAlert() {
        const $alertNo = page.locator('ion-alert button', { hasText: 'No' })
        if (await $alertNo.isVisible()) {
          await $alertNo.click()
        }
      }

      /**
       * The reader can raise its 'Most Recent Page Read' sync dialog at any point,
       * and the dialog's backdrop swallows pointer events, so an unrelated click
       * elsewhere on the page just times out. Dismiss it whenever it appears,
       * keeping our current position ('No').
       */
      async function autoDismissAlerts() {
        await page.addLocatorHandler(
          page.locator('ion-alert:visible'),
          async (alert) => {
            const $no = alert.locator('button', { hasText: 'No' })
            const $button = (await $no.count())
              ? $no.first()
              : alert.locator('button').last()

            await $button.click({ timeout: 5000 }).catch(() => {})
          },
          { noWaitAfter: true }
        )
      }

      async function writeResultMetadata() {
        const temp = metadataPath + '.tmp'
        await fs.writeFile(
          temp,
          JSON.stringify(normalizeBookMetadata(result), null, 2)
        )
        await fs.rename(temp, metadataPath)
      }

      function getTocItems(
        rawTocItem: AmazonRenderTocItem,
        { depth = 0 }: { depth?: number } = {}
      ): TocItem[] {
        const positionId = rawTocItem.tocPositionId
        const page = getPageForPosition(positionId)

        const tocItem: TocItem = {
          label: rawTocItem.label,
          positionId,
          page,
          depth
        }

        const tocItems: TocItem[] = [tocItem]

        if (rawTocItem.entries) {
          for (const rawTocItemEntry of rawTocItem.entries) {
            tocItems.push(...getTocItems(rawTocItemEntry, { depth: depth + 1 }))
          }
        }

        return tocItems
      }

      function getPageForPosition(position: number): number {
        if (!result.locationMap) return -1

        let resultPage = 1

        // TODO: this is O(n) but we can do better
        for (const { startPosition, page } of result.locationMap
          .navigationUnit) {
          if (startPosition > position) break

          resultPage = page
        }

        return resultPage
      }

      await page.setViewportSize(viewport)
      console.warn('Reader viewport', viewport.width + '×' + viewport.height)
      await autoDismissAlerts()
      await dismissPossibleAlert()
      await ensureFixedHeaderUI()
      await updateSettings()

      console.log('Waiting for book reader to load...')
      await page
        .waitForSelector(krRendererMainImageSelector, { timeout: 60_000 })
        .catch(() => {
          console.warn(
            'Main reader content may not have loaded, continuing anyway...'
          )
        })

      // Metadata, navigation and TOC may arrive in separate render responses.
      const until = Date.now() + 8000
      while (
        Date.now() < until &&
        (!result.locationMap ||
          !pendingToc ||
          (!result.meta && !renderBookMetadata))
      )
        await delay(150)
      // Some editions supply a page map while the reader only shows locations.
      await getPageNav()
      const usesLocations =
        footerLabels.some((label) =>
          /\b(?:location|loc\.?)\s*:?\s*\d/i.test(label)
        ) &&
        !footerLabels.some((label) =>
          /\bpage\s*:?\s*(?:\d|[ivxlcdm]+\b)/i.test(label)
        )
      if (usesLocations && result.locationMap?.locations?.length) {
        const numeric = readNavigation({
          ...result.locationMap,
          navigationUnit: []
        })
        if (numeric?.mode === 'location') fallbackMap = numeric.map
      }
      if ((!result.locationMap || usesLocations) && fallbackMap) {
        locationMode = true
        result.locationMap = fallbackMap
        console.warn(
          'Using Kindle locations. Page fields in this export represent location numbers.'
        )
      }
      if (!result.locationMap)
        throw new Error(
          'No numbered pages or usable numeric Kindle locations. Map fields: ' +
            mapFields
        )
      if (pendingToc)
        result.toc = pendingToc.flatMap((item) =>
          getTocItems(item, { depth: 0 })
        )

      // Record the initial page navigation so we can reset back to it later
      const initialPageNav = await getPageNav()
      const initialPage = initialPageNav.page
      const initialLabel = frontMatterLabel(footerLabels)
      if (initialPage !== undefined) {
        restorePosition = () => goTo(initialPage, true)
      } else if (initialLabel) {
        // 'Go to page' only takes numbers, so walk back from the first one.
        const firstPage = result.locationMap.navigationUnit[0]!.page
        restorePosition = async () => {
          await goToPage(firstPage, true)
          for (let i = 0; i < 100; i++) {
            await getPageNav()
            if (frontMatterLabel(footerLabels) === initialLabel) return
            const src = await image.getAttribute('src')
            await page
              .locator('.kr-chevron-container-left')
              .click({ timeout: 5000 })
            if (!(await imageChangedFrom(src))) break
            // The footer can lag behind the image
            await delay(300)
          }
          throw new Error(`Could not find ${initialLabel}`)
        }
      }

      // At this point, we should have recorded all the base book metadata from the
      // initial network requests.
      // Current reader versions never fetch `startReading` or `YJmetadata.jsonp`
      // over a path we can observe, so neither `info` nor `meta` may have been
      // captured. `info` is unused downstream, and everything downstream needs
      // from `meta` is present in the render TARs, so fall back to those rather
      // than failing the whole extraction.
      if (!result.info) {
        console.warn(
          'no `startReading` response observed; continuing without it'
        )
      }

      if (!result.meta && renderBookMetadata) {
        const firstNumberedPage = result.locationMap?.navigationUnit.find(
          (navUnit) => navUnit.page >= 1
        )

        console.warn('synthesizing book meta from render metadata')
        result.meta = {
          asin,
          title: renderBookMetadata.bookTitle,
          authorList: normalizeAuthors(renderBookMetadata.authors ?? []),
          language: renderBookMetadata.lang,
          startPosition:
            firstNumberedPage?.startPosition ??
            renderBookMetadata.firstPositionId
        } as AmazonBookMeta
      }

      assert(result.meta, 'expected book meta to be initialized')
      assert(result.toc?.length, 'expected book toc to be initialized')
      assert(result.locationMap, 'expected book location map to be initialized')

      result.nav.startContentPosition = result.meta.startPosition
      result.nav.totalNumPages = result.locationMap.navigationUnit.reduce(
        (acc, navUnit) => {
          return Math.max(acc, navUnit.page ?? -1)
        },
        -1
      )
      assert(result.nav.totalNumPages > 0, 'parsed book nav has no pages')
      result.nav.startContentPage = getPageForPosition(
        result.nav.startContentPosition
      )

      const parsedToc = parseTocItems(result.toc, {
        totalNumPages: result.nav.totalNumPages
      })
      result.nav.endContentPage =
        parsedToc.firstPostContentPageTocItem?.page ?? result.nav.totalNumPages
      result.nav.endContentPosition =
        parsedToc.firstPostContentPageTocItem?.positionId ??
        result.nav.endPosition

      result.nav.totalNumContentPages = Math.min(
        parsedToc.firstPostContentPageTocItem?.page ?? result.nav.totalNumPages,
        result.nav.totalNumPages
      )
      assert(result.nav.totalNumContentPages > 0, 'No content pages found')
      const pageNumberPaddingAmount = `${result.nav.totalNumContentPages * 2}`
        .length

      const start = result.nav.startContentPage
      const end = result.nav.totalNumContentPages
      assert(
        Number.isInteger(start) && start >= 0 && start <= end,
        'Invalid page range'
      )
      const filename = (i: number, n: number) =>
        path.join(
          pageScreenshotsDir,
          String(i).padStart(pageNumberPaddingAmount, '0') +
            '-' +
            String(n).padStart(pageNumberPaddingAmount, '0') +
            '.png'
        )
      const checkpoint = path.join(outDir, 'checkpoint.json')
      const report = path.join(outDir, 'verification.json')
      const key = hashObject({
        asin,
        revision,
        start,
        end,
        locations: result.locationMap.navigationUnit,
        viewport,
        version: 2
      })
      let resumeAt: number | undefined
      const screens = await resumePrefix(
        checkpoint,
        key,
        start,
        end,
        filename,
        locationMode,
        (n) => {
          resumeAt = n
        }
      )
      for (const { index, page, screenshot } of screens)
        result.pages.push({ index, page, screenshot })
      const from = screens.length
        ? (resumeAt ?? screens.at(-1)!.page + 1)
        : start
      if (screens.length)
        console.warn(
          'Reusing',
          screens.length,
          locationMode
            ? 'verified screenshots. Resuming at location'
            : 'verified screenshots. Resuming at page',
          from
        )
      const oldSrc = await image.getAttribute('src')
      if (initialPageNav.page !== from) await goTo(from)
      else console.log('Already at the requested starting position', from)

      async function waitForFrame(
        previous: string | null,
        expected?: number,
        priorPage?: number,
        allowOvershoot = false
      ) {
        let deadline = Date.now() + 20_000
        let prompted = false
        let ready = false
        let lastPage: number | undefined
        let candidate = ''
        const skipped = new Set<string>()
        let stableSince = 0
        while (Date.now() < deadline) {
          const nav = await getPageNav()
          lastPage = nav?.page
          const roman = footerLabels
            .join(' ')
            .match(/\bpage\s*:?\s*([ivxlcdm]+)\s+of\s+\d+/i)?.[1]
          if (
            lastPage === undefined &&
            !roman &&
            !prompted &&
            deadline - Date.now() < 17_000
          ) {
            prompted = true
            deadline = Date.now() + 60_000
            console.warn(
              '\nReader footer:',
              JSON.stringify(footerLabels).slice(0, 300)
            )
            console.warn(
              locationMode
                ? 'Click the reader progress label until it shows Location. Waiting up to 60 seconds...'
                : 'No readable page number. In the reader, click the progress label until it shows Page. Waiting up to 60 seconds...'
            )
          }
          const src = await image.evaluate(
            (img: any): string | null => {
              return img.complete && img.naturalWidth > 0
                ? img.getAttribute('src')
                : null
            },
            undefined,
            { timeout: 5000 }
          )
          ready = Boolean(src && src !== previous)
          // A jump can land on the screen immediately before the target.
          // Never use a Roman front-matter label as a numbered content page.
          if (
            expected !== undefined &&
            src &&
            ready &&
            ((roman && lastPage === undefined) ||
              (lastPage !== undefined && lastPage < expected))
          ) {
            const label = roman ?? String(lastPage)
            const key = 'before/' + label + '/' + src
            if (candidate !== key) {
              candidate = key
              stableSince = Date.now()
            } else if (Date.now() - stableSince >= 900) {
              if (skipped.has(src) || skipped.size >= 64)
                throw new Error(
                  'Could not reach page ' + expected + ' from ' + label
                )
              skipped.add(src)
              console.warn(
                'Advancing from page',
                label,
                'towards page',
                expected
              )
              await page
                .locator('.kr-chevron-container-right')
                .click({ timeout: 10_000 })
              previous = src
              candidate = ''
              deadline = Date.now() + 20_000
            }
            await delay(150)
            continue
          }
          if (
            lastPage !== undefined &&
            (expected === undefined ||
              lastPage === expected ||
              (locationMode && lastPage > expected) ||
              (allowOvershoot && lastPage > expected)) &&
            src &&
            src !== previous
          ) {
            const key = lastPage + '/' + src
            const unusual =
              !locationMode &&
              priorPage !== undefined &&
              (lastPage < priorPage || lastPage > priorPage + 1)
            if (candidate !== key) {
              candidate = key
              stableSince = Date.now()
            } else if (Date.now() - stableSince >= (unusual ? 2400 : 600)) {
              return { page: lastPage, src }
            }
          } else {
            candidate = ''
          }
          await delay(150)
        }
        throw new Error(
          'Reader did not settle on ' +
            (expected ?? 'the next screen') +
            (locationMode
              ? '. Last resolved location: '
              : '. Last footer page: ') +
            (lastPage ?? 'unknown') +
            '. Printed map entries: ' +
            (printedMap?.navigationUnit.length ?? 0) +
            '. Footer labels: ' +
            JSON.stringify(footerLabels).slice(0, 300) +
            '. New image ready: ' +
            ready +
            '. Saved screens: ' +
            result.pages.length
        )
      }

      let frame = await waitForFrame(
        initialPageNav?.page === from ? null : oldSrc,
        from
      )
      async function advance(current: { page: number; src: string }) {
        const next = await waitForFrame(current.src, undefined, current.page)
        // Keep the actual screen reached by one forward click. A direct
        // jump to an absent printed label can skip part of this screen.
        if (next.page >= current.page) {
          if (
            !locationMode &&
            next.page > current.page + 1 &&
            current.page < end
          )
            console.warn(
              '\nFooter jumped from',
              current.page,
              'to',
              next.page,
              '— retaining screen order and flagging the gap for review.'
            )
          return next
        }
        // A delayed footer can fill a gap on the following screen.
        if (
          next.page >= start &&
          !screens.some((item) => item.page === next.page)
        ) {
          console.warn(
            '\nPreviously unseen footer label',
            next.page,
            'after',
            current.page
          )
          return next
        }
        const target = current.page + 1
        if (target > end)
          throw new Error(
            'Unexpected backward turn at final content page ' +
              current.page +
              '. Checkpoint retained.'
          )
        console.warn(
          '\nUnexpected page transition',
          current.page,
          'to',
          next.page,
          '— checking page',
          target
        )
        // Do not commit an out-of-order screen. Ask Kindle for the missing
        // page and require a fresh image with the exact printed label.
        await goTo(target)
        return waitForFrame(next.src, target, current.page, true)
      }

      const started = Date.now()
      const retained = screens.length
      const seen = new Set<string>()
      console.warn(
        locationMode ? 'Reading from location' : 'Reading from page',
        frame.page,
        'through',
        result.nav.totalNumContentPages
      )
      while (frame.page <= result.nav.totalNumContentPages) {
        const pageNav = frame
        const src = frame.src
        if (seen.has(src))
          throw new Error('Repeated screen on page ' + frame.page)
        seen.add(src)
        const index = result.pages.length

        const blob = await pRace<{ type: string; base64: string } | undefined>(
          (signal) => [
            (async () => {
              while (!signal.aborted) {
                const blob = capturedBlobs.get(src)

                if (blob) {
                  capturedBlobs.delete(src)
                  return blob
                }

                await delay(1)
              }
            })(),

            delay(10_000, { signal })
          ]
        )

        assert(
          blob,
          `no blob found for src: ${src} (index ${index}; page ${pageNav.page})`
        )

        const renderedPageImageBuffer = await sharp(
          Buffer.from(blob.base64, 'base64')
        )
          .png({ quality: 90 })
          .toBuffer()

        const screenshotPath = filename(index, pageNav.page)
        if (index === retained) {
          const size = await sharp(renderedPageImageBuffer).metadata()
          console.warn('Saved image dimensions', size.width + '×' + size.height)
        }
        if (await isBlank(renderedPageImageBuffer))
          console.warn('Possibly blank screen:', screenshotPath)
        if (index === retained) {
          if (!retained) await backupExport(outDir)
          await saveJson(report, { status: 'in progress', start, end })
          await saveJson(checkpoint, { key, complete: false, screens })
        }
        await fs.writeFile(screenshotPath + '.tmp', renderedPageImageBuffer)
        await fs.rename(screenshotPath + '.tmp', screenshotPath)
        const pageChunk = {
          index,
          page: pageNav.page,
          screenshot: screenshotPath
        }
        result.pages.push(pageChunk)
        screens.push({ ...pageChunk, digest: digest(renderedPageImageBuffer) })
        await writeResultMetadata()
        await saveJson(checkpoint, { key, complete: false, screens })
        const line = progress(
          start,
          end,
          from,
          frame.page,
          Date.now() - started,
          false,
          locationMode,
          screens.length
        )
        if (process.stderr.isTTY) process.stderr.write('\r' + line + '    ')
        else console.warn(line)

        // A printed page may span multiple screens. Only click once per frame.
        const next = page.locator('.kr-chevron-container-right')
        const total = result.nav.totalNumPages
        let hasNext = true
        if (locationMode || frame.page === total) {
          // The last screen's footer shows its first location, which is often
          // lower than the total, so a missing arrow is what marks the end.
          hasNext = await next.waitFor({ timeout: 5000 }).then(
            () => next.isEnabled(),
            () => false
          )
        }
        if (hasNext) {
          // The arrow can also stay on the last screen without doing anything.
          // One screen holds a few dozen locations at most, so further from the
          // end than that is a real failure.
          const maybeLast = total - frame.page <= (locationMode ? 50 : 0)
          await next.click({ timeout: 10_000 }).catch((err: unknown) => {
            if (!maybeLast) throw err
          })
          hasNext = !maybeLast || (await imageChangedFrom(frame.src))
        }
        if (!hasNext) {
          if (frame.page < end)
            console.warn(
              `\nNo next page after ${frame.page} of ${end}. Check that the last saved screen is the end of the book.`
            )
          break
        }
        frame = await advance(frame)
      }
      assert(result.pages.length, 'No screenshots saved. Check the page range.')
      console.warn('\nChecking saved images...')
      const summary = await audit(screens, start, end, locationMode)
      await saveJson(report, summary)
      if (locationMode)
        console.warn(
          'File checks only. Printed-page coverage is unavailable for this book.'
        )
      console.log(
        summary.coveredPages,
        locationMode ? 'distinct Kindle locations,' : 'printed pages,',
        screens.length,
        'screens.',
        report
      )
      if (summary.blankScreens.length)
        console.warn('Review possible blank screens:', summary.blankScreens)
      if (summary.missingPages.length)
        console.warn(
          'Printed labels without verified screens. Review verification.json:',
          summary.missingPages
        )
      if (summary.invalidScreens.length)
        throw new Error(
          'Missing pages: ' +
            summary.missingPages.join(', ') +
            '; invalid files: ' +
            summary.invalidScreens.join(', ') +
            '. Rerun to retry.'
        )
      await saveJson(checkpoint, {
        key,
        complete: summary.complete,
        finished: true,
        screens
      })
      console.warn(
        progress(
          start,
          end,
          from,
          end,
          Date.now() - started,
          true,
          locationMode,
          screens.length
        )
      )
      console.log(metadataPath)
    } finally {
      await page.removeAllListeners('response', { behavior: 'wait' })
      if (restorePosition && !page.isClosed()) {
        try {
          await restorePosition()
        } catch (err) {
          console.warn('Could not restore your reading position', err)
        }
      }
    }
  } finally {
    await context.close()
  }
}

function readerViewport(value = '1280x1686') {
  const match = /^(\d{3,4})x(\d{3,4})$/i.exec(value.trim())
  const width = Number(match?.[1]),
    height = Number(match?.[2])
  if (!match || width < 900 || width > 2048 || height < 720 || height > 2400)
    throw new Error(
      'Use KINDLE_VIEWPORT=1280x1686 (width 900–2048, height 720–2400)'
    )
  return { width, height }
}

function progress(
  start: number,
  end: number,
  from: number,
  current: number,
  elapsed: number,
  finished = false,
  locations = false,
  count?: number
) {
  const fraction = finished ? 1 : (current - start) / (end - start + 1)
  const bars = Math.floor(fraction * 20)
  const seconds =
    current > from
      ? Math.ceil(((elapsed / 1000) * (end - current + 1)) / (current - from))
      : 0
  const eta = finished
    ? '0s'
    : seconds
      ? Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's'
      : 'estimating'
  return (
    '[' +
    '#'.repeat(bars) +
    '-'.repeat(20 - bars) +
    '] ' +
    Math.floor(fraction * 100) +
    (locations ? '% | location ' : '% | page ') +
    current +
    '/' +
    end +
    (count === undefined ? '' : ' | ' + count + ' screens') +
    ' | ETA ' +
    eta
  )
}

/**
 * Prompts for input without the script's background logging scribbling over
 * the question.
 *
 * The reader page keeps streaming network events while we're sitting in the
 * signin flow, so `console.log` calls from those handlers overwrite inquirer's
 * prompt line and make it look like the script has hung. We buffer any logs
 * that arrive while the prompt is open and flush them once it's answered.
 */
async function promptWithoutLogNoise(message: string): Promise<string> {
  const log = console.log
  const buffered: unknown[][] = []
  console.log = (...args: unknown[]) => {
    buffered.push(args)
  }

  const rule = '\u2500'.repeat(60)
  log(`\n${rule}`)
  log('ACTION REQUIRED')
  log('Enter the code if Amazon is asking for one, or press enter to skip.')
  log(rule)

  try {
    return await input({ message })
  } finally {
    console.log = log

    for (const args of buffered) {
      log(...args)
    }
  }
}

await main()
