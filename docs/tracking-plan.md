# tracking plan

Umami, self-hosted at analytics.sixtom.com. No cookies; `?test` ejects a browser
(`?test=0` rejoins). Event wiring is pinned by `umami-events.test.ts`.

## the funnel

| step         | event                                                                                                          | where it fires                    | counts                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------- |
| 1. land      | pageview                                                                                                       | browser                           | every visit, with referrer + `utm_*`                                         |
| 2. intent    | `cta_hero_waitlist`, `cta_hero_teardown`, `cta_faq_book`, `footer_book`, `footer_notify`, …                    | browser click                     | clicks, bots with JS included                                                |
| 3a. waitlist | `cta_waitlist_submit` / `cta_notify_submit` → **`notify_signup_success`**                                      | click / **server**                | server accepted the form and sent mail. Listmonk adds are counted separately |
| 3b. qualify  | `book_step_next` (`step`) → `book_submit` → **`book_qualified`** / **`book_disqualified`** (`stage`, `budget`) | click / **server**                | server events skip honeypot, time-trap and the e2e address                   |
| 4. booked    | `book_qualified_booking_click` → cal.com booking                                                               | click / Studio `/api/cal` webhook | the booking itself lives in Studio's leads pipeline, not Umami               |

Bold events are the conversions. They fire from the server with the visitor's
IP + user agent in the payload, so Umami puts them in the same session as the
pageview that carried the UTMs. That's what makes "signups by source" readable
(Umami → Attribution, or a Funnel report: `/` → `book_submit` → `book_qualified`).

## waitlist validation

Compare distinct visits on the same page. Both forms set `source` to `home` or
`notify`. The existing button events count clicks, including clicks on an
incomplete form. Pressing Enter can also submit.

- `waitlist_started` records the first edit to either visible field per form.
- `waitlist_invalid` records each field the browser flags. One attempt can flag
  both fields. Only the field name (`email` or `message`) and a fixed reason
  (`required`, `format` or `other`) accompany the source. No input values or
  validation messages are sent.
- `waitlist_valid_submit` records the browser submit event after native
  validation. Delivery can still fail. Compare with POSTs to `/notify` and
  `notify_signup_success` in separate steps.

A visitor can correct errors and submit in the same visit. Count the first
success per visit and reconcile new list memberships separately. A repeat
submission can send mail again without adding a new member.

## engagement, on every page

From `src/lib/engagement.js`. The same file runs threesam.com and
pyredivers.com, so these names match across all three sites (and are
hyphenated, unlike the funnel events above).

| event                               | data                   | fires when                                                                         |
| ----------------------------------- | ---------------------- | ---------------------------------------------------------------------------------- |
| `scroll-25` `-50` `-75` `-100`      |                        | that far down the page, once per page view. Pages under two screens are skipped    |
| `engaged-10s` `-30s` `-60s` `-180s` |                        | that many seconds with the page in front of the visitor (hidden tabs do not count) |
| `outbound-click`                    | `host`, `path`, `from` | any off-site link, left or middle click                                            |
| `media-play`, `media-25` … `-end`   | `src`                  | a video or sound with its sound on. Nothing on the site plays one yet              |

Each mark is its own event name so Umami's Journey and Funnel reports can put
them in order, for example `/` → `scroll-50` → `cta_hero_waitlist` →
`notify_signup_success`.

To read one visitor: Umami → sixtom.com → **Sessions**, pick a session. Its
page views and events are listed in the order they happened. **Reports →
Journey** shows the common paths across everyone.

## tag every link you send

Most pushes are DMs and email, and those arrive with no referrer (the LinkedIn
app strips it). Untagged, they all read as "direct". Tag them:

| param          | values                                                |
| -------------- | ----------------------------------------------------- |
| `utm_source`   | `dm`, `email`, `pyre`, `referral`, `x`                |
| `utm_medium`   | `dm`, `newsletter`, `podcast`, `social`               |
| `utm_campaign` | the push: `outreach-2026-10`, `ep4`, `waitlist-reply` |
| `utm_content`  | optional placement: `bio`, `shownotes`, `clip-<slug>` |

Example: `https://sixtom.com/?utm_source=dm&utm_medium=dm&utm_campaign=outreach-2026-10`

Lowercase, hyphens, no spaces. pyre links keep pyre's own convention
(`utm_campaign=ep<N>`).

## known blind spots

- **Booked calls** aren't in Umami: read them from Studio's leads (cal.com webhook).
- **Teardown starts** happen by email reply: count them in the inbox.
- **Dark social** (a forwarded link, a podcast mention) shows as direct even when
  tagged links exist. Ask on the intro call how they found you.
