# Changelog

## Unreleased

- **The tiles follow Color Theory's tokens.** Each `--ct-*` default is now `var(--palette-*, <old default>)`, so a site with Color Theory gets its colors, dark mode included, and a site without it sees no change. A `--ct-*` variable you set yourself still wins. Tested: a new test checks each mapping and that every old default is kept as the fallback. Not tested: the tokens' contrast in a real site's theme (Color Theory checks its own pairs).

## 0.2.1 (2026-12-12)

**Security release: yes. Host action: check your options.** Setup now refuses a `verifyHuman` that is not a function (including `false`), a malformed `rateLimit`, `trustProxy`, `clientAddress` or `subjectPrefix`, so a host that passed odd values must fix them before upgrading.

- Fixed input checks and logging problems found in a test audit.
- Refuse line breaks, NUL, other control characters and invisible Unicode direction or spacing characters in the name or email before trimming.
- Trim ordinary surrounding whitespace, including nonbreaking spaces. Tabs, form feeds and vertical tabs are also trimmed at the edges of the email and refused inside it.
- Validate `verifyHuman`, `rateLimit`, `trustProxy`, `clientAddress` and `subjectPrefix` at startup.
- Return 503 when a shared rate-limit store fails to answer within five seconds and clear the timer when the store settles.
- Refuse Unicode format characters and blank fillers in the name, email and configured subject prefix.
- A name may hold the zero-width joiner and non-joiner so Persian and Indian names are accepted. The email still refuses them.

## 0.2.0 (2026-11-24)

- Search is smarter about spelling of the query. `searchTopics` ignores spaces and punctuation ("presspodcast", "press-podcast" and "Press podcast" all match), matches the first letters of the words of a label or synonym for a single token of 2 or more letters ("tp" finds Tabletop Playground; add "TTPG" as a synonym to find it by that), and ranks an exact match first, then a prefix of a label or synonym, then the existing tiers. A word only matches inside one word, never across two. Repeated words count once, and only the first 200 characters and 12 distinct words are searched (exported as `MAX_QUERY` and `MAX_WORDS`); the search box takes 200 characters. No fuzzy matching. The fallback stays last. Tested: 124 tests in all (98 server, 26 component; 11 new): squashed input, hyphens, accents, initials, exact before prefix, synonym-only hits, no match across words, repeated words, the length and word caps with a timing check on a 60,000-character query, non-matches and the fallback. Not tested: the component in a browser with the new matches.

- Search ignores filler words and ranks by how many meaningful words match, with full matches first. `searchTopics(topics, query, limit, fallback = 'other')` always puts the fallback topic last, so a search with no match still offers Something else (the component takes `fallbackTopic`). After a send, the message gets focus and scrolls into view, and the no-JS redirect ends with `#contact-result` (exported as `resultAnchor`). `unknownTopic` shows the choose-a-topic message. New optional `text.formHeading` (h2) and `text.emailHint`. Messages carry an aria-hidden icon and a bold lead word (`errorLead`, `sentLead`), for WCAG 1.4.1.

Tested (this change): 113 tests in all (87 server, 26 component; 14 new): filler words, ranking, fallback last, redirect anchor, focus and scroll after a send or an error, unknownTopic wording, icons and lead word, heading and hint. Not tested: a real screen reader, a phone browser, the anchor landing in a real browser, scroll behavior in a real layout (scrollIntoView is stubbed).

## 0.1.0 (2026-11-21)

- First version, 0.1.0. A Payload plugin that adds `POST <path>` (default `/contact`) and `GET <path>/topics`, and a React component at `/react`. Topics, synonyms, routes and tiles come from options. The server routes by topic id only, refuses unknown topics, sends through Payload's email adapter with the sender as reply-to, and stores nothing. Honeypot, per-address and per-email rate limits that fail closed, and refusal of line breaks in the name and email. The component is an ARIA 1.2 combobox with a no-JS fallback (select, tile links, redirecting form post).
- New: optional `verifyHuman({ token, address, req })` (the sign-up plugin's shape) and `humanTokenField`. Off unless set. It runs after the address count and honeypot and before validation, routing or sending; only exactly `true` passes, and a refusal (400 `human`) never says why. The component takes a `humanCheck` slot, and the no-JS post forwards the token.
- Fixed after review: no forwarded header is trusted by default (`trustProxy` picks `'x-forwarded-for'` or `'x-real-ip'`), so a spoofed `X-Real-IP` no longer resets the count. The built-in limiter is capped at `maxKeys` (50000) and refuses new keys when full. The address is counted before the body is read; bodies over 64 KB and multipart are refused. `verifyHuman` has a timeout (`verifyTimeoutMs`, 10 s) and refuses on timeout or a token over 2048 characters. New optional `rateLimit: { store }` with `hit(key, windowMs)`; a store that throws refuses the send. The README says the in-memory limit is per instance. The release job runs `npm ci --ignore-scripts` and pins npm 11.15.0.

Tested: 99 tests (81 server, 18 component); the 9 new ones cover the spoofed headers, the key cap, the size and multipart refusals, the streamed cutoff, the human check timeout and token cap, and the store (counts, throws, bad count). Earlier: 90 tests (72 server, 18 component). Server: routing, unknown topics, client-supplied addresses ignored, validation, header injection, honeypot, limits and fail-closed limiter, no-JS redirects, the human check (off, true, token and address and request reach the hook, false, throw, rejection and non-true values refuse, no reason given, the no-JS post), nothing public carries an address, option errors, search. Component: server-rendered no-JS markup, combobox roles and keys, announcements, tiles, the form, refusals. Ten guards were mutation-checked and each fails a test when removed. Not tested: a real Redis or database store, a real proxy, a body streamed from a real network, the release workflow (not run), a real site, a real email adapter or mail delivery, a real screen reader, a phone browser, contrast measured with a tool, several server processes.
