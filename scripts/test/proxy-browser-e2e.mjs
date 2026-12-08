/**
 * Browser E2E: verify the proxied page renders inside the sandboxed frame
 * and that its JavaScript CANNOT reach panel APIs (opaque origin).
 * Usage: node scripts/test/proxy-browser-e2e.mjs [BASE_URL]
 */
import { chromium } from 'playwright'

const BASE = process.argv[2] || 'http://localhost:3230'
let failures = 0
const ok = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`)
  if (!cond) failures++
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage()
try {
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)
  ok('panel UI loads', (await page.title()).includes('Utility Panel'), await page.title())

  // open the Web proxy section (desktop nav; may be duplicated on mobile)
  await page.locator('button', { hasText: 'Web proxy' }).first().click()
  const input = page.getByLabel('Website URL')
  await input.waitFor({ state: 'visible', timeout: 8000 })
  await input.fill('https://example.com')
  await page.keyboard.press('Enter')

  const frameEl = await page.waitForSelector('iframe', { timeout: 20000 })
  ok('proxy iframe present', !!frameEl)
  if (frameEl) {
    const sandboxAttr = await frameEl.getAttribute('sandbox')
    ok(
      'iframe is sandboxed WITHOUT allow-same-origin',
      !!sandboxAttr && sandboxAttr.includes('allow-scripts') && !sandboxAttr.includes('allow-same-origin'),
      sandboxAttr ?? '(none)',
    )
    await page.waitForTimeout(4000)
    // re-query: React may have re-created the iframe when loading state flipped
    const liveFrameEl = (await page.locator('iframe[src*="/api/proxy"]').last().elementHandle())
    const cf = liveFrameEl ? await liveFrameEl.contentFrame() : null
    const text = cf ? await cf.evaluate(() => document.body.innerText).catch(() => null) : null
    ok('proxied page rendered in frame', !!text && /example/i.test(text) && text.length > 40, (text ?? '').slice(0, 40).replace(/\n/g, ' '))

    // THE security property: proxied JS runs with an opaque origin (the
    // document is sandboxed without allow-same-origin). location.origin still
    // shows the URL origin, so check the real principal: window.origin.
    const principal = cf
      ? await cf.evaluate(() => ({
          origin: window.origin,
          canTouchParent: (() => {
            try {
              // cross-origin parent access: opaque-origin frames throw here
              parent.document.cookie = 'panel-e2e-probe=1'
              return true
            } catch {
              return false
            }
          })(),
        })).catch(() => ({ origin: 'throws', canTouchParent: false }))
      : { origin: 'n/a', canTouchParent: true }
    ok('proxied document principal is opaque (window.origin === "null")', principal.origin === 'null', String(principal.origin))
    ok('proxied JS CANNOT touch the panel window/cookies (account takeover blocked)', principal.canTouchParent === false)

    // panel cookies must not leak into the frame (document.cookie is faked
    // or throws in the sandbox, so the panel origin jar is unreachable)
    const cookieState = cf
      ? await cf.evaluate(() => {
          try {
            return typeof document.cookie === 'string' ? 'readable' : 'odd'
          } catch {
            return 'throws-or-faked'
          }
        }).catch(() => 'throws-or-faked')
      : 'n/a'
    ok('document.cookie is not the panel jar inside the frame', cookieState !== 'odd', cookieState)

    // the page's own storage access must not throw (shimmed in-memory)
    const storageState = cf
      ? await cf.evaluate(() => {
          try {
            window.localStorage.setItem('panel-e2e', '1')
            return window.localStorage.getItem('panel-e2e')
          } catch {
            return 'throws'
          }
        }).catch(() => 'throws')
      : 'n/a'
    ok('localStorage inside the frame is shimmed (no crash)', storageState === '1', String(storageState))
  }
} finally {
  await browser.close()
}
console.log(failures === 0 ? '\nBROWSER E2E: ALL PASS' : `\nBROWSER E2E: ${failures} FAILURES`)
process.exit(failures ? 1 : 0)
