import nodemailer, { type Transporter } from 'nodemailer'
import parseAddresses from 'nodemailer/lib/addressparser'
import * as env from '$app/env/private'
import type { RequestEvent } from '@sveltejs/kit'
import { site } from '#lib/content/site.js'

const MAX_NAME_LENGTH = 120
const MAX_EMAIL_LENGTH = 254
const MAX_MESSAGE_LENGTH = 5000
export const MAX_REQUEST_BYTES = 20_000

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DEFAULT_MIN_SUBMIT_MS = 3000
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000
const DEFAULT_MAX_REQUESTS_PER_WINDOW = 5
const RATE_LIMIT_SWEEP_AT = 10_000

function parsePositiveNumber(value: string | undefined, fallback: number): number {
	const parsedValue = Number(value)
	return Number.isFinite(parsedValue) && parsedValue > 0 ? parsedValue : fallback
}

const MIN_SUBMIT_MS = parsePositiveNumber(env.CONTACT_FORM_MIN_SUBMIT_MS, DEFAULT_MIN_SUBMIT_MS)
const RATE_LIMIT_WINDOW_MS = parsePositiveNumber(
	env.CONTACT_FORM_RATE_LIMIT_WINDOW_MS,
	DEFAULT_RATE_LIMIT_WINDOW_MS
)
const RATE_LIMIT_MAX_REQUESTS = parsePositiveNumber(
	env.CONTACT_FORM_RATE_LIMIT_MAX_REQUESTS,
	DEFAULT_MAX_REQUESTS_PER_WINDOW
)

const requestLog = new Map<string, number[]>()

export function resetRateLimitForTests(): void {
	requestLog.clear()
}

function getClientIp(event: Pick<RequestEvent, 'request' | 'getClientAddress'>): string {
	try {
		const addr = event.getClientAddress()
		if (addr) return addr
	} catch {
		// fall through to header parsing
	}
	const forwardedFor = event.request.headers.get('x-forwarded-for')
	if (forwardedFor) {
		return forwardedFor.split(',')[0]?.trim() ?? 'unknown'
	}
	const realIp = event.request.headers.get('x-real-ip')
	if (realIp) {
		return realIp.trim()
	}
	return 'unknown'
}

function sweepRateLimit(now: number): void {
	for (const [key, timestamps] of requestLog) {
		const fresh = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS)
		if (fresh.length === 0) requestLog.delete(key)
		else requestLog.set(key, fresh)
	}
}

function isRateLimited(ip: string): boolean {
	const now = Date.now()
	if (requestLog.size > RATE_LIMIT_SWEEP_AT) sweepRateLimit(now)
	const recentAttempts =
		requestLog.get(ip)?.filter((timestamp) => now - timestamp < RATE_LIMIT_WINDOW_MS) ?? []
	recentAttempts.push(now)
	requestLog.set(ip, recentAttempts)
	return recentAttempts.length > RATE_LIMIT_MAX_REQUESTS
}

// Nodemailer may drop or rewrite a malformed address. Check before starting
// either send so the notification cannot succeed while confirmation fails.
function isSingleMailbox(email: string): boolean {
	if (!EMAIL_REGEX.test(email) || /[<>]/.test(email)) return false
	const parsed = parseAddresses(email, { flatten: true })
	return parsed.length === 1 && parsed[0]?.address === email
}

function hasHeaderInjection(value: string): boolean {
	return /[\r\n]/.test(value)
}

type SubmissionResult =
	{ ok: true; message: string; suspicious?: true } | { ok: false; status: number; message: string }

const SUCCESS_MESSAGE = "you're on the list. check your inbox."

// Honeypot + time-trap silently 200 so attackers can't learn which layer
// filtered them. `suspicious` = "not a real visitor" (those, plus the e2e test
// address): callers skip side effects (the /notify listmonk subscribe, the
// analytics conversion) without breaking the fake success the sender sees.
function suspicious(): SubmissionResult {
	return { ok: true, message: SUCCESS_MESSAGE, suspicious: true }
}

let cachedTransporter: Transporter | null = null
function getTransporter(): Transporter {
	cachedTransporter ??= nodemailer.createTransport({
		host: env.SMTP_SERVER,
		port: parsePositiveNumber(env.SMTP_PORT, 587),
		secure: false,
		requireTLS: true,
		tls: { minVersion: 'TLSv1.2' },
		auth: { user: env.SMTP_EMAIL, pass: env.SMTP_TOKEN }
	})
	return cachedTransporter
}

/**
 * 'waitlist' is the notify form, 'contact' is everything else. The two need
 * different mail: a waitlist joiner gets the teardown claim, and Sam's copy
 * needs to be identifiable, which `Contact: Waitlist signup` was not - every
 * signup arrived under the same subject.
 */
type SubmissionKind = 'waitlist' | 'contact'

// The reply is still the gate, and the teardown behind it is paid: the reply
// qualifies, the price qualifies harder. Bots fill forms and never answer
// email, so a signup that never replies costs a database row and nothing else.
//
// The ask is one plain sentence on purpose. This buyer is a founder whose team
// stalled on AI, not someone with a repo to paste; "how does your team work
// today" is answerable from a phone in thirty seconds.
//
// Module scope because nothing in it is per-request; building it inside the
// handler re-joined it on every submission, including the contact ones that
// throw it away.
const WAITLIST_BODY = [
	"you're on the list.",
	'',
	'one team a month, by appointment. i tell you straight when the next seat opens.',
	'',
	`if you'd rather not wait, start with the teardown: $${site.teardown.priceUSD.toLocaleString('en-US')},`,
	`${site.teardown.creditNote}. i look at how your team works today, record a`,
	"10-minute Loom on where it's stuck, and write down what i'd fix first. you keep",
	"it either way, and i'll tell you if you don't need me.",
	'',
	'either way, reply with a line or two: what you asked your team to do, and',
	'where it stalled.',
	'',
	'- sam'
].join('\n')

export async function processSubmission(
	formData: FormData,
	event: Pick<RequestEvent, 'request' | 'getClientAddress'>,
	kind: SubmissionKind = 'contact'
): Promise<SubmissionResult> {
	function readString(field: string): string {
		const value = formData.get(field)
		return typeof value === 'string' ? value : ''
	}

	const name = readString('name').trim()
	const email = readString('email').trim()
	const message = readString('message').trim()
	const company = readString('company')
	const enhanced = readString('enhanced') === '1'
	const formStartedAtRaw = readString('formStartedAt')
	const formStartedAt = formStartedAtRaw !== '' ? Number(formStartedAtRaw) : undefined

	if (!name || !email || !message) {
		return { ok: false, status: 400, message: 'every field is required.' }
	}

	if (
		name.length > MAX_NAME_LENGTH ||
		email.length > MAX_EMAIL_LENGTH ||
		message.length > MAX_MESSAGE_LENGTH ||
		!isSingleMailbox(email) ||
		hasHeaderInjection(name) ||
		hasHeaderInjection(email)
	) {
		return {
			ok: false,
			status: 400,
			message: "that didn't go through. check your email address and try again."
		}
	}

	if (company.trim() !== '') return suspicious()

	// Time-trap only runs when the lazy enhancement script set `enhanced=1`.
	// Real visitors whose JS failed to load (ad-blockers, defer race, blocked CSP)
	// would otherwise get a silent 200 with no email sent — which is worse than
	// skipping this single layer and relying on honeypot + rate-limit + validation.
	if (enhanced) {
		if (typeof formStartedAt !== 'number' || Number.isNaN(formStartedAt)) return suspicious()
		if (Date.now() - formStartedAt < MIN_SUBMIT_MS) return suspicious()
	}

	const clientIp = getClientIp(event)
	if (isRateLimited(clientIp)) {
		return { ok: false, status: 429, message: 'too many tries. give it a minute and try again.' }
	}

	// E2E bypass; env var unset in production, exact-match comparison.
	const testEmail = (env.CONTACT_FORM_TEST_EMAIL ?? '').trim()
	if (testEmail !== '' && email === testEmail) return suspicious()

	const transporter = getTransporter()

	const confirmation =
		kind === 'waitlist'
			? {
					from: env.SMTP_EMAIL,
					to: email,
					subject: "you're on the list - show me the thing",
					text: WAITLIST_BODY
				}
			: {
					from: env.SMTP_EMAIL,
					to: email,
					subject: `Contact SIXTOM`,
					text: 'Contact form submission received! We look forward to talking to you soon.'
				}

	const notification = {
		from: env.SMTP_EMAIL,
		to: env.SMTP_RECIPIENT_EMAIL,
		replyTo: email,
		// Lead with the address: the waitlist form hardcodes name to
		// "Waitlist signup", so every one of these used to arrive identical.
		subject: kind === 'waitlist' ? `waitlist: ${email}` : `Contact: ${name}`,
		text: message
	}

	try {
		await Promise.all([transporter.sendMail(confirmation), transporter.sendMail(notification)])
		return { ok: true, message: SUCCESS_MESSAGE }
	} catch (error) {
		console.error('send-email failed:', error instanceof Error ? error.message : 'unknown')
		return {
			ok: false,
			status: 500,
			message: "that didn't send on my end. try again in a few minutes."
		}
	}
}
