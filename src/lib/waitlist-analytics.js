// The homepage posts natively. /notify enhances the same form. Capture observes
// both without intercepting either submit or reading what the visitor typed.
const started = new WeakSet()

/** @param {HTMLFormElement | null} form */
function sourceOf(form) {
	const source = form?.dataset['waitlist']
	if (source === 'home' || source === 'notify') return source
	return null
}

/** @param {Event} event */
function onField(event) {
	const field = event.target
	if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return
	if (field.name !== 'email' && field.name !== 'message') return
	const form = field.form
	const source = sourceOf(form)
	if (!form || !source || !window.umami) return

	if (event.type === 'invalid') {
		let reason = 'other'
		if (field.validity.valueMissing) reason = 'required'
		else if (field.validity.typeMismatch) reason = 'format'
		window.umami.track('waitlist_invalid', { source, field: field.name, reason })
	} else if (!started.has(form)) {
		started.add(form)
		window.umami.track('waitlist_started', { source })
	}
}

document.addEventListener('input', onField, true)
// Native invalid events fire once per invalid field and do not bubble.
document.addEventListener('invalid', onField, true)
document.addEventListener(
	'submit',
	(event) => {
		if (!(event.target instanceof HTMLFormElement)) return
		const source = sourceOf(event.target)
		if (source) window.umami?.track('waitlist_valid_submit', { source })
	},
	true
)
