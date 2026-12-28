import { test, expect, type Page } from '@playwright/test'

// src/lib/engagement.js in a real browser. The real tracker is kept out (it
// ignores localhost, and would take window.umami for itself) and a stand-in
// remembers what it was told. The module is the same file as the garden's,
// where the media and page-change paths are tested.
type Call = [name: string, data?: unknown]

async function named(page: Page, prefix: string): Promise<() => Promise<Call[]>> {
	await page.route('https://analytics.sixtom.com/**', (route) => route.abort())
	await page.addInitScript(() => {
		const calls: unknown[][] = []
		;(window as unknown as { __calls: unknown[][] }).__calls = calls
		window.umami = { track: (...args: unknown[]) => void calls.push(args) }
	})
	return () =>
		page.evaluate(
			(prefix) =>
				(window as unknown as { __calls: Call[] }).__calls.filter(([name]) =>
					name.startsWith(prefix)
				),
			prefix
		)
}

const toTheEnd = (page: Page) =>
	page.evaluate(() => {
		window.scrollTo(0, document.documentElement.scrollHeight)
	})

test('scroll depth: each quarter of the home page, once', async ({ page }) => {
	const scrolls = await named(page, 'scroll-')
	await page.goto('/')
	await page.waitForTimeout(300)
	expect(await scrolls(), 'fired on load').toEqual([])

	await toTheEnd(page)
	await expect.poll(scrolls).toEqual([['scroll-25'], ['scroll-50'], ['scroll-75'], ['scroll-100']])

	await page.evaluate(() => {
		window.scrollTo(0, 0)
	})
	await toTheEnd(page)
	await page.waitForTimeout(300)
	expect(await scrolls(), 'counted twice').toHaveLength(4)
})

test('time in view: marks at ten and thirty seconds', async ({ page }) => {
	const engaged = await named(page, 'engaged-')
	await page.clock.install()
	await page.goto('/')
	await page.clock.runFor(9_000)
	expect(await engaged()).toEqual([])
	await page.clock.runFor(22_000)
	expect(await engaged()).toEqual([['engaged-10s'], ['engaged-30s']])
})

test('a link off the site is counted, a link within it is not', async ({ page }) => {
	const outbound = await named(page, 'outbound-')
	await page.goto('/')
	await page.evaluate(() => {
		for (const href of ['https://example.com/there?x=1', '/faq']) {
			const a = Object.assign(document.createElement('a'), { href })
			a.addEventListener('click', (event) => {
				event.preventDefault()
			})
			document.body.append(a)
			a.click()
		}
	})
	expect(await outbound()).toEqual([
		['outbound-click', { host: 'example.com', path: '/there', from: '/' }]
	])
})

for (const [path, source] of [
	['/', 'home'],
	['/notify', 'notify']
] as const) {
	test(`waitlist analytics on ${path} distinguish validation from a submit without typed values`, async ({
		page
	}) => {
		await page.setViewportSize({ width: 390, height: 844 })
		const calls = await named(page, 'waitlist_')
		await page.goto(path)
		const form = page.locator('form')
		const email = form.locator('[name="email"]')
		const submit = form.locator('button[type="submit"]')
		// Keep this document and the spy alive through both the native and enhanced submit.
		await form.evaluate((element) => {
			element.addEventListener(
				'submit',
				(e) => {
					e.preventDefault()
					e.stopImmediatePropagation()
				},
				{ capture: true }
			)
		})
		await form.locator('input[name="company"]').evaluate((element) => {
			element.dispatchEvent(new Event('input', { bubbles: true }))
		})
		expect(await calls()).toEqual([])
		await email.fill('incomplete')
		await submit.click()
		await email.fill('reader@example.com')
		await form.locator('textarea[name="message"]').fill('private project description')
		await submit.click()
		expect(await calls()).toEqual([
			['waitlist_started', { source }],
			['waitlist_invalid', { source, field: 'email', reason: 'format' }],
			['waitlist_invalid', { source, field: 'message', reason: 'required' }],
			['waitlist_valid_submit', { source }]
		])
	})
}

test('waitlist analytics ignore other forms', async ({ page }) => {
	const calls = await named(page, 'waitlist_')
	await page.goto('/notify')
	await page.evaluate(() => {
		// Exercise the guard in a document where the tracker is actually running.
		const form = document.createElement('form')
		const email = document.createElement('input')
		email.name = 'email'
		email.required = true
		form.append(email)
		document.body.append(form)
		email.dispatchEvent(new Event('input', { bubbles: true }))
		email.checkValidity()
		form.dispatchEvent(new Event('submit', { bubbles: true }))
	})
	expect(await calls()).toEqual([])
	await page.goto('/book')
	await expect(page.locator('script[src*="waitlist-analytics"]')).toHaveCount(0)
})
