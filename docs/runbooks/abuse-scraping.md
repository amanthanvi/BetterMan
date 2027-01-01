# Abuse / scraping

**Symptoms**

- Sudden RPS spike, especially to `/api/v1/search`.
- High 429 counts, high cache miss rates, rising infra cost.

**Immediate checks**

- Top IPs / user agents (aggregate only; do not store full query text).
- Request distribution by route.
- Cache headers present (ETag + Cache-Control) and honored.

The project is excluded from Observability Plus to save cost (see Build cost controls in `vercel-ops.md`). That leaves one day of runtime logs and no Query breakdown by IP, user agent, or route. Start from Firewall events. If you need those breakdowns, re-include the project under **Billing → Observability Plus → Manage projects** for the incident. It bills $1.20 per million events, and BetterMan generates about three events per request.

**Mitigations**

- Tighten rate limits (search stricter than page fetch).
- Block abusive IPs at the edge (preferred) or at app layer (temporary).
- Consider adding a low-cost proof-of-work / challenge at edge if sustained.

**Follow-ups**

- Re-evaluate default UI debounce and paging behavior.
- Add alerts for unusual traffic patterns.

## Non-browser reads and Vercel challenges (#388)

`429` plus `x-vercel-mitigated: challenge` identifies a Vercel challenge, not an
app rate-limit response. **Identify the challenge source in Firewall events
before applying exemptions**: inspect the matched custom rule, managed ruleset,
or Attack Mode setting. On 2026-10-30 the source was the managed Bot Protection
ruleset (action: challenge). The four rules below are live, placed after the
`Cost guard: API rate limit` custom rule. A bypass skips every later rule, so
putting it after the rate limit keeps that limit on `/api/v1/suggest`.

Vercel's [Attack Mode](https://vercel.com/docs/vercel-firewall/attack-mode) and
[bot protection](https://vercel.com/docs/bot-management) already let verified bots
through automatically. This includes verified answer/search agents such as
GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-SearchBot, Claude-User,
PerplexityBot, Perplexity-User and Google-Extended; a claimed User-Agent alone is
not verification. Keep Bytespider and CCBot disallowed in robots.txt, along with
the SEO backlink crawlers SERankingBacklinksBot and SemrushBot (see
[Other heavy traffic](#other-heavy-traffic-2026-11-20)). Answer engines, search
engines and other crawlers retain the public policy with `/api/` disallowed.

The minimal exemption set is four custom Firewall **Bypass** rules. Combine each
path condition with **Method is any of GET, HEAD**. Keep abusive-IP blocks first,
then these rules before challenge rules; bypass skips subsequent custom and
managed WAF rules:

| Rule | Request Path |
| --- | --- |
| Root text, including robots.txt | Matches expression `^/[^/]+\.txt$` |
| Canonical text manuals | Matches expression `^/man/[^/]+/[^/]+\.txt$` |
| OpenSearch descriptor | Equals `/opensearch.xml` |
| OpenSearch suggestions | Equals `/api/v1/suggest` |

Apply through **Firewall → Configure → Add New… → Rule**. [Custom rule docs](https://vercel.com/docs/vercel-firewall/vercel-waf/custom-rules)
exclude `bypass` from `vercel.json`; Next config cannot exempt traffic challenged
before Next runs. If Attack Mode is the source, confirm the narrow exemptions
work before relying on them; do not disable global protection as a workaround.

Do **not** add a broad `/man/` HTML bypass. HTML retains per-request CSP nonces;
an HTML bypass plus edge rate limiting is deferred until the man-page redesign
brings edge caching. Text shares the HTML section payload cache and the page
API's public response caching (one-hour shared TTL), with the existing page
limit at origin (300/IP/minute). Suggestions keep their search limit
(60/IP/minute). The static OpenSearch descriptor needs no Convex rate-limit call.
Vercel must overwrite `x-vercel-forwarded-for` at ingress; the app trusts it.
Without it, requests share the anonymous bucket.

Sitemap discovery remains in robots.txt: `/sitemap.xml` indexes per-distro and
chunk sitemaps (`/sitemap-debian.xml`, `/sitemap-debian-1.xml`, and peers). Verified
search bots retain access through existing bot protection. Sitemaps are outside
this minimal anonymous Bypass set; investigate any verified-bot failures in
Firewall events rather than widening the rules.

After publishing, check anonymous GET/HEAD on `/tar.txt`, `/tar.1.txt`,
`/man/tar/1.txt`, `/opensearch.xml`, and
`/api/v1/suggest?q=ta&format=opensearch` without challenge cookies. Check text
content type/nosniff, missing-page 404s, origin rate limits and their security
headers, and suggestion results containing `tar`. Verify HTML and sitemaps using
a verified-bot request, not just a spoofed User-Agent. Finally add BetterMan as a
search engine in real Chrome and Firefox on production and type `ta`. Local E2E
proves the HTTP contract, not production exemptions or browser registration.

## Chromium fingerprint challenge (2026-11-06)

Review by 2027-01-15. The custom rule `Cost guard: challenge Chromium JA4 cb7bf5808d99 (review 2027-01-15)` (id `rule_probe_ja4_QjDurB`) sits after the four #388 bypass rules and the [Windows Chrome deny](#windows-chrome-deny-2026-12-22) added on 2026-12-22, followed by the d8a2 deny rule and the tripwire. Text and OpenSearch reads therefore never reach it. It **challenges** a request when both conditions hold:

- JA4 digest equals `t13d1517h2_8daaf6152771_cb7bf5808d99`.
- User-Agent does not contain `bot`.

That digest is a common Chromium TLS handshake, not a scraper-only signature: FoxIO's JA4 README uses it as its Chrome example. Real Chromium browsers and headless Chromium both present it: on 2026-11-08 Chrome 157 presented it on its first TLS connection and `t13d1518h2_8daaf6152771_e2d80978ab2e` on resumed ones, so current Chrome meets this challenge on first contact and passes it automatically. Keep this rule's action at challenge. Never deny the whole digest, and never add a persistent action, because both would block real visitors on shared residential IPs. The Windows Chrome deny below covers only ten User-Agents on this digest.

Why challenge it here:

- `cb7bf5808d99` sent about 500 requests a day until 11-02. It then sent 30K, 61K and 132K on 11-03 to 11-05, but only 8 of the 3,415 Web Analytics beacons recorded on 11-04 and 11-05.
- 3,349 of those beacons came from `t13d1516h2_8daaf6152771_d8a2da3f94cd`. They fell on a day when total beacons jumped from a few hundred to about 3,300, so they are not proof of where real visitors arrive. On 11-07 and 11-08 that digest turned out to be mostly automation; see the next section.
- Its User-Agents rotated across Chrome 150–154, from residential ISPs in many countries.
- 73% of those requests got the app's 429. Each one still cost a proxy invocation, Fluid CPU and a Convex rate-limit call.
- The 2026-11-20 review kept the challenge and moved the review to 2026-12-04. Challenges fell to 389–5,472 a day from 11-11 to 11-17, then the scraper returned: 42,602 on 11-18 and 18,896 on 11-19. In the 24 hours before the review, the challenged requests rotated across Chrome 150–154 on Windows, macOS, Linux and ChromeOS, from residential ISPs worldwide. About 1–2% were solved (398 on 11-18, 0.9%; 429 on 11-19, 2.3%).
- Allowed traffic on the digest, most of it after solved challenges, did not look like real visitors overall. From 11-09 to 11-20 it fetched `/favicon.svg` 928 times beside 1,280 Web Analytics beacons, about three favicons per four page views. In the 24 hours before the review, one Chrome 154 Windows User-Agent sent 1,129 of its 1,374 allowed requests. Some current Chrome 155–158 visitors did pass the challenge, as designed.
- The 2026-12-04 review kept the challenge and moved the review to 2026-12-18. Per billing day (08:00 UTC), challenges ran 12–49K a day from 11-20 to 11-28, then 168K on 11-29, 21.6K on 11-30, 266K on 12-01, 267K on 12-02 and 161K on 12-03. In the past day the challenged requests were the same Chrome 150–154 rotation, with Edge 151–154, from residential ISPs. 0.5–13% were solved (1,253 of 266K on 12-01; 1,836 of 14K on 11-26). Allowed traffic on the digest ran 1.3–11.4K a day and fetched `/favicon.svg` 0.7–0.9 times per Web Analytics beacon. In the 24 hours to 12-04 15:00 UTC, one Chrome 154 Windows User-Agent sent 12,643 of the digest's 13,042 allowed requests, and those allowed requests were mostly `/_vercel/insights/view` (2,907), `/sw.js` (2,828) and `/favicon.svg` (2,558).
- The 2026-12-18 review kept the challenge and moved the review to 2027-01-01 (config version 30). Per billing day from 12-04 to 12-17, the rule took 22–109K Firewall `challenge` actions a day (108.6K on 12-10), with 2.3–10.4K `challenge-solved` and 0.2–1.1K `challenge-failed`. Solves rose from 2.3–4.8K a day on 12-04..11 (4.1–10.1% of challenges) to 6.2–10.4K on 12-12..17 (12.3–31.6%). Allowed traffic on the digest rose from 8.3–16.9K a day on 12-04..11 to 21.7–35.7K on 12-12..17, and fetched `/favicon.svg` 0.79–0.86 times per Web Analytics beacon on every day. From 12-04 08:00 to 12-18 15:00 UTC the digest had 291,324 allowed requests (sum of the per-day rows), and one Chrome 154 Windows User-Agent sent 204,665 of them. In the 24 hours to 12-18 14:59 UTC the rule took 83,469 `challenge`, 11,496 `challenge-solved` and 1,022 `challenge-failed` actions. In the 15:07 re-run the challenged requests were the same Chrome 150–154 rotation on Windows, macOS and Linux, with Edge 153, led by DigitalOcean (6.3K) and US ISPs. The allowed traffic is indirect evidence about solved sessions, since these counts do not show which requests followed a solved challenge. The log-only test fails on all three conditions: allowed traffic sent 1.7–8.3K beacon requests a day, not a few hundred; one Chrome 154 User-Agent dominates, and current Chrome 158–159 is about 1.3% (at least 3,786 requests, in the top 15 User-Agent rows); and `/favicon.svg` ran 0.79–0.86 per beacon, not far rarer.
- On each billing day from 12-05 to 12-17, the digest's allowed `/_vercel/insights/view` requests equaled 96.0–98.3% of betterman's billed Web Analytics Events (8,273 against 8,489 on 12-16). This compares two counts and is not a join: counting every Firewall action, the other top-15 digests sent 687–4,679 beacon requests a day on 12-05..17, and total beacon requests were 1.17–2.51 times billed events. On 12-04 they were 44%; that day `t13d1516h2_8daaf6152771_d8a2da3f94cd` also sent 4,180 beacon requests (every Firewall action), most likely the old User-Agent set before the deny rule went live at 15:26 UTC (inferred). Billed Web Analytics Events for betterman rose from a mean of 2.8K a day on 12-05..11 to 6.8K on 12-12..17. With about 0.8 favicon fetches per beacon and one dominant User-Agent, the pattern suggests automated page views (inferred). Which of these requests became billed events, and how many visitors they represent, is not measured.
- The 2027-01-01 review kept the challenge and moved the review to 2027-01-15 (config version 37). The Windows Chrome deny below now takes most of the digest first. On full billing days 12-23..31 the challenge still took 6.4–16.2K `challenge` actions a day, far above the 500-a-day baseline, with 33–1,607 `challenge-solved`. It is not a case for log: 5,946 of the digest's 6,209 allowed requests in the past day carried one Linux Chrome 152 User-Agent, 99% of whose allowed traffic came from DigitalOcean, with about one `/sw.js` fetch per Web Analytics beacon.
- On 12-31 the digest's allowed beacon requests (998) equaled 76% of betterman's 1,316 billed Web Analytics Events, down from 96–98% on 12-05..17. Adding `t13d1518h2_8daaf6152771_e2d80978ab2e` (294), which Chromium presents on resumed connections, gives 98%.

Limits:

- A challenge needs a browser that runs JavaScript, and a solved challenge lasts one hour.
- A visitor with JavaScript disabled who presents this fingerprint cannot open HTML pages, though the text routes stay open.
- Challenged API routes work only within a valid session. A visitor on this fingerprint who keeps a tab open past the hour gets a 403 from `/api/v1/search` and the licenses lookup until the page reloads. `/api/v1/suggest` is bypassed.
- Requests stopped by the challenge incur no CDN Requests or Fast Data Transfer. Requests that pass it count as normal usage.
- Bot conditions (`bot_name`, `bot_category`, `bot_status`) need a Priority project, and the API answers 402. The User-Agent condition is therefore a deliberate compatibility exemption for the crawlers seen on this fingerprint (DuckDuckBot, ShapBot). It is not identity verification: a scraper that adds `bot` to its User-Agent passes this rule. If app 429s on man pages climb again, re-identify the source.
- Custom rules run before the managed rulesets, so this challenge applies before Bot Protection's verified-agent allowance. A verified agent on this fingerprint whose User-Agent lacks `bot`, such as Perplexity-User or Lighthouse, is challenged.

Checks:

- The Firewall events API reports only per-IP system actions, so watch the rule under **Firewall → Traffic**: choose it in the filter menu. Without Observability Plus the view covers the past day. Longer ranges open a prompt to include the project in Plus; cancel it.
- Total Web Analytics cannot show harm from this rule: before the challenge the fingerprint sent 8 of 3,415 beacons, the 2026-11-05 total was a one-day spike, and on 12-05..17 its allowed beacon requests equaled 96–98% of betterman's billed Web Analytics Events (two counts, not a join), in a pattern that suggests automated page views. Read the rule's challenge outcomes instead. The Traffic view's legend shows only Challenged; the split comes from the query that view sends to `/api/observability-api/v1/metrics` (metric `vercel.firewall_action.count`, grouped by `wafAction`), which returns `challenge`, `challenge-solved` and `challenge-failed`. Mostly failed or unanswered challenges mean automation. Many solved challenges mean something that runs JavaScript presents this fingerprint, which can be headless automation (the next section's scraper solved 16,470 Bot Protection challenges in a day). Set the rule to log only with evidence of real visitors as well: volume near the site's usual few hundred page views a day, User-Agents that match the fingerprint's real Chrome versions, and `/favicon.svg` fetched far less often than pages. On 2026-11-08 the past day showed 60,810 challenged, 4 solved and 0 failed, so the challenge stayed.
- The same past-day query also works without a browser: `POST https://api.vercel.com/metrics/v1?teamId=<team id>` with a Vercel REST token as a bearer token. Longer windows answer 402 without Observability Plus, and `vercel.function_invocation.count` covers only the last 30 minutes. This body returns the rule's outcomes over a day:

  ```json
  {"metrics": {"value": {"metric": "vercel.firewall_action.count", "aggregation": "count"}},
   "outputs": ["value"],
   "groupBy": ["wafRuleId", "wafAction"],
   "rowLimit": 50,
   "orderBy": [{"metric": "value", "direction": "desc"}],
   "scope": {"ownerId": "<team id>", "projectIds": ["<project id>"]},
   "timeRange": {"start": "<now minus 24 h, ISO 8601>", "end": "<now, ISO 8601>"},
   "filter": "wafRuleId:\"rule_probe_ja4_QjDurB\""}
  ```

  For traffic, use `vercel.request.count` grouped by `clientUserAgent`, `clientJa4Digest`, `requestPath`, `asnName` or `wafAction`. Join filters such as `clientJa4Digest:"…"` and `wafAction:"allow"` with ` AND `.
- At each review, if matches have stayed near the 500-a-day baseline with flat runtime cost, set the rule inactive.
- To roll back at any time, set the rule inactive or to log under **Firewall → Configure**, which edits the current configuration. Do not re-activate an earlier configuration version for this: it also undoes every later change, including the deny rule below.

If the scraper changes fingerprint, group allowed traffic by **JA4 Digest** in the Firewall monitoring view (the last 24 hours). Alternatively, briefly re-include the project in Observability Plus and query `client_ja4_digest`. Vercel allows 5 enables per project per week; a sixth answers 429 until the week resets. Compare Web Analytics beacons per request rather than raw counts: the busiest fingerprint can be a mainstream browser.

## Windows Chrome deny (2026-12-22)

Review by 2027-01-15. The custom rule `Cost guard: deny Windows Chrome 145-154 on Chromium JA4 cb7bf5808d99 (review 2027-01-15)` (id `rule_cost_guard_deny_windows_chrome_145_154_on_chromium_ja_4_cb7bf580_Uh8CEg`) went live on 2026-12-23 at 02:24 UTC (config version 33), on the owner's decision. It sits directly before the challenge rule above. It **denies** a request when both conditions hold:

- JA4 digest equals `t13d1517h2_8daaf6152771_cb7bf5808d99`.
- User-Agent matches `^Mozilla/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit/537\.36 \(KHTML, like Gecko\) Chrome/(14[5-9]|15[0-4])\.0\.0\.0 Safari/537\.36$`: exactly ten strings. Edge, macOS, Linux, ChromeOS, Android, Chrome 155 or later and anything with a suffix do not match. They still meet the challenge, unless the User-Agent contains `bot`, which the challenge rule exempts.

Why deny here, in the 24 hours to 2026-12-23 02:05 UTC:

- The scraper now solves the challenge: 49,905 `challenge-solved` against 123,146 `challenge` actions (40.5%), up from 12.3–31.6% on 12-12..17.
- The digest sent 185,778 of the 219,963 allowed requests (84%). These ten User-Agents sent 185,587 of them (99.9%).
- It sent 41,190 of about 41,600 allowed `/_vercel/insights/view` requests, beside 40,229 `/sw.js` and 38,221 `/favicon.svg` fetches: a fresh browser profile on nearly every page view.
- betterman's billed Web Analytics Events rose from 8.1K on 12-17 to 18.0–35.6K a day on 12-18..21, and its daily cost from $0.53 to $1.03–1.58.

Limits:

- A real visitor on Windows with one of these outdated Chrome versions gets a 403 when the browser presents this digest. Their number is unknown. The whole digest sent about 500 requests a day before the scraper arrived on 11-03.
- The four bypass rules run first, so plain-text and OpenSearch routes stay open.
- The scraper can change its User-Agent or handshake. Then group allowed traffic by `clientUserAgent` and `clientJa4Digest` again.

Checks:

- Before it went live, the rule ran with a random request header in place of the digest. All ten User-Agents got 403 on `/section/1`. Chrome 115, 144, 155, 156 and 159, Edge 154, a full-version Chrome 154, a crawler suffix, and macOS and Linux Chrome 154 did not. `/robots.txt` cannot be used for this test, because a bypass rule covers it.
- First 15.5 minutes live (02:25:30–02:41 UTC) against the 15.5 minutes before: allowed requests fell from 2,585 to 414 (−84%), and allowed `/_vercel/insights/view` requests from 484 to 0. The rule denied 1,744 requests, all with the ten User-Agents. This is a short sample, so read billed Web Analytics Events and Function Invocations from the 12-23 billing day on.
- The 2027-01-01 review kept the rule and moved the review to 2027-01-15 (config version 37). On full billing days 12-23..31 it took 43.6–76.0K `deny` actions a day, falling from 76.0K on 12-23 to 44.9K on 12-31. All 550,077 requests it denied by 2027-01-01 14:57 UTC carried the ten User-Agents, from at least 1,000 networks (the query's row limit) led by residential ISPs. 190,971 of them were `/favicon.ico`, most likely browsers asking for an icon after the 403 page (inferred), so denies overstate attempted page views.

  | betterman, mean per billing day | 12-18..21 | 12-23..31 |
  | --- | ---: | ---: |
  | Web Analytics Events | 25,463 | 509 |
  | Function Invocations | 160.5K | 66.9K |
  | Cost | $1.26 | $0.26 |

  - The rule is not the only cause. ExaSearchBot sent 51,711 allowed requests on 12-18, and #601, which opens a manual in one request instead of two, merged on 12-23.
  - Whether the scraper moved is open. Linux Chrome 152 is the one User-Agent growing on this digest; see "Review, 2027-01-01" under Other heavy traffic.
- To roll back, set the rule inactive under **Firewall → Configure**. The challenge rule then applies to these requests again.

## Impossible User-Agent deny (2026-11-08)

Active again since 2026-12-04; review by 2027-01-15. The custom rule `Cost guard: deny impossible UAs on Chromium JA4 d8a2da3f94cd (re-activated 2026-12-04, review 2027-01-15)` (id `rule_cost_guard_deny_impossible_u_as_on_chromium_ja_4_d8a2da3f94cd_re_M1k7vJ`) sits after the challenge rule above, followed only by the tripwire in the next section. It denied 62,058 requests on 11-09 and 158 on 11-10, nearly all with the scraper's ten stale User-Agents, then 0–4 a day from 11-11 to 11-19, so the 2026-11-20 review switched it off. The same ten User-Agents returned on the digest, so the 2026-12-04 review set it active again with unchanged conditions (see Checks). It **denies** a request when all three conditions hold:

- JA4 digest equals `t13d1516h2_8daaf6152771_d8a2da3f94cd`.
- User-Agent matches `Firefox/|Chrome/(1[0-2][0-9]|[1-9]?[0-9])\.`: Firefox, or Chrome 129 and older.
- User-Agent does not contain `bot`.

The digest alone is a mainstream Chrome handshake (real Chrome 146 presents it), so the rule never denies on the digest. It denies only User-Agents that this TLS stack cannot send: Firefox sends its own cipher list (17 ciphers, hash `5b57614c22b0`), and public JA4 sources tie this digest to Chrome 132–149, after Chrome's ALPS codepoint change. Chrome 129 and older send the older digests `02713d6af862` or `b1ff8ab2d16f`. A real visitor matches only if their browser presents a current Chromium handshake while claiming to be Firefox or an old Chrome, which takes a User-Agent switcher.

Vercel's `re` operator matches anywhere in the value, not the whole value. On 2026-11-08 a temporary deny rule with this regex, scoped to a random User-Agent token, answered 403 to Firefox 121, Chrome 118 and 120 and Edge 119 User-Agents, and let Chrome 146 and 153 through. The rule was then removed.

Why deny here:

- On 11-07 and 11-08 the digest sent about 178K requests a day from residential ISPs in many countries (VNPT, PTCL, Jio, Turk Telekom). Its User-Agents rotated through Chrome 118–120, Firefox 120–121 and Chrome 146. Other modern Chrome versions sent about 300 requests a day.
- It solved Bot Protection's challenge: 16,470 of the day's 16,540 solves. Another challenge would not stop it.
- It fetched `/favicon.svg` and `/sw.js` on nearly every page view (about 29K each, beside 29K Web Analytics beacons), so it opens each page in a fresh browser profile. `proxy.ts` ran on both files, so each fetch also cost an invocation; since 2026-11-08 its matcher skips them and `next.config.ts` sets their security headers, with a worker CSP that keeps `connect-src 'self'` on `/sw.js`. Those beacons are fake page views: Web Analytics events rose from 5.7K on 11-06 to 26.5K on 11-07.
- Function Invocations rose from 82.7K on 11-06 to 191.7K on 11-07, and team spend from $1.27 to $2.17 a day.
- A dry run over the 24 hours before the rule went live matched 149,173 of the digest's 177,564 requests (84%).

Limits:

- Its Chrome 146 User-Agent (about 25.5K requests a day, Windows and Linux) was almost entirely its service worker fetching `/sw.js`: page loads carried the spoofed User-Agent, but the service worker sent the browser's real one. Denying the page loads stops those fetches too, so the rule leaves Chrome 146 alone; real Chrome 146 visitors present this digest. Do not widen the regex to Chrome versions that this fingerprint really sends.
- If the scraper switches to current User-Agents, this rule stops matching. The tripwire below catches it if it keeps overriding its User-Agent without client hints; otherwise re-identify it as in the previous section.
- As with the challenge rule, the `bot` exemption is not identity verification.
- Never add a persistent action.

Checks:

- While it is inactive, watch `t13d1516h2_8daaf6152771_d8a2da3f94cd` for its old User-Agent set (Firefox 120–121, Chrome 118–120, Edge 119–120). If those return at volume, set the rule active again; that restores the 2026-11-08 rule and does not broaden it.
  - 2026-12-04: they returned. Per billing day the ten User-Agents sent 77–1,043 allowed requests a day on the digest from 11-20 to 12-01, then 11,331 on 12-02, 4,113 on 12-03 and 19,172 on 12-04 by 15:00 UTC. In the 24 hours to 12-04 15:00 UTC they sent 20,255 allowed requests from 1,000 or more networks (the `asnName` query returned its 1,000-row limit), led by residential ISPs (Uzbektelekom, Turk Telekom, PLDT, Converge). They included `/_vercel/insights/view` 3,855 times and `/favicon.svg` 3,849 times: about one favicon per Web Analytics beacon, the fresh-profile pattern of 11-07 and 11-08, so those beacons are most likely fake page views. The digest's Windows Chrome 146 User-Agent sent 3,966 allowed requests in the same window. A joint query over the 24 hours to 15:11 UTC counted 3,839 `/sw.js` requests from that User-Agent on the digest, most likely the scraper's service worker again, as on 11-08. Applying the rule's regex and `bot` exemption to every User-Agent on the digest in the 24 hours to 15:00 UTC matched 20,261 of 28,174 requests of every action: the ten old User-Agents (20,258: the 20,255 allowed plus 3 challenged) and 3 Edge 129 strings with three-part `Chrome/129.x.y` versions, two of them also claiming `Windows NT 11.0`. The review set the rule active again with unchanged conditions.
- Each review keeps it active while its denies are the old User-Agent set and nothing suggests real visitors. The set returned 12 days after the rule was switched off on 2026-11-20, and had already reached 1,043 on 11-25. If its denies fall to near zero, the review weighs that against this return before switching it off again.
  - 2026-12-18: kept active, review moved to 2027-01-01. Per billing day it took 14,867 Firewall `deny` actions on 12-04 (config version 27, which re-activated it, was saved at 15:26 UTC) and 3,060 on 12-05, then 2–34 a day from 12-06 to 12-17. Of the 18,095 requests it denied from 12-04 08:00 to 12-18 15:00 UTC (by request count), 18,087 carried the ten old User-Agents (1,731–1,916 each). All denied requests came from 1,000 or more networks (the query's row limit), led by residential ISPs (Turk Telekom, Uzbektelekom, Saudi Telecom). The other 8 were single requests: Chrome 111, 123 and 124 on Windows, three Edge 128–129 strings with three-part versions, an Android 6 WebView claiming Chrome 55, and a Bytespider string claiming Chrome 70, a declared crawler rather than a visitor. All claim Chrome 129 or older, so none can present this handshake without a User-Agent override. The Android string is the WebView User-Agent of a 2016 Galaxy S7 (`SM-G930A`, Android 6.0.1). To present this handshake, an app would need a Chromium 132–149 engine and would have to replace its whole User-Agent with that old string. It sent one request in the window, also seen in the past day, and the breakdowns give no request-level context. The review judged it not plausibly a real visitor. An in-app browser usually adds its own token to the engine's User-Agent; this one replaces the whole string with a 2016 device string, and in the past day it was denied alongside 25 old-set denies (the past day's 28 denies came from 27 networks). If anything plausibly real appears among the denies, the log criterion applies. In the past day 3 of the 28 denies were outside the old set (the Android string, Chrome 111 and Chrome 124), against 8 of 18,095 over the window; watch that share. The review weighed the near-zero denies against the set's return at surge volume 12 days after the 11-20 switch-off (after lower volume from day five) and kept the rule.
  - 2027-01-01: kept active, review moved to 2027-01-15 (config version 37). From 12-18 08:00 to 2027-01-01 14:57 UTC it denied 5,620 requests, and 5,610 carried the ten old User-Agents (539–584 each). The other 10 claim Chrome 30–125 or Firefox 68. None suggests a real visitor: Chrome 30, 47 and 53 predate the TLS 1.3 handshake they arrived on, and current Chrome for Android no longer sends a device model. Denies were 4–1,693 a day, 31 on 12-31, so the set is quiet but still returns.
- While it is active, choose it under **Firewall → Traffic** and read its User-Agents. Every denied User-Agent should be Firefox or Chrome 129 or older. If Chrome 130 or newer appears, or anything else suggests real visitors, set the rule to log.
- To roll back, set the rule inactive or to log under **Firewall → Configure**. Do not re-activate an older configuration version for this: it also undoes every later change.

## Client-hints tripwire (2026-11-08)

Review by 2027-01-15. The custom rule `Tripwire: log Chromium TLS + desktop Chrome UA without client hints (review 2027-01-15)` (id `rule_tripwire_log_chromium_tls_desktop_chrome_ua_without_client_hints_97FSXl`) sits last. It **logs** a request when all six conditions hold:

- JA4 digest contains `_8daaf6152771_`, the Chromium cipher list, on fresh and resumed connections alike.
- User-Agent contains `Chrome/`.
- The `sec-ch-ua` header is absent.
- User-Agent does not match `Mobile|Android`.
- User-Agent does not match `bot|compatible|Lighthouse`.
- Path is not `/sw.js` (added 2026-11-20).

Desktop Chromium sends `sec-ch-ua` on documents and their subresources. Automation that sets its User-Agent through the DevTools protocol (`Network.setUserAgentOverride`) without client-hint metadata sends none of the `sec-ch-ua*` headers, whatever version it claims. On 2026-11-08 a local Chrome 157 sent the hints natively and with an override that carried metadata, and sent none with an override that did not, on the document and its subresources. So the tripwire catches a scraper that rotates to current User-Agents, which the deny rule above cannot. Mobile User-Agents are exempt because in-app browsers that replace their User-Agent may drop the hints. Declared crawlers and tools are exempt too.

The exception is the service worker script. On 2026-11-20 a local headless Chrome 157 sent the hints on the page and none on its `/sw.js` fetch (`Sec-Fetch-Dest: serviceworker`); a headed Chrome against production has not been checked. From 11-09 to 11-20 the tripwire logged about 1,750 requests by request count (about 1,500 by Firewall action count), 96% of them `/sw.js`. Most carried one Chrome 154 Windows User-Agent on the challenged `cb7bf5808d99` digest, probably the scraper's own service worker after a solved challenge. Current Chrome 156 and 157 on Windows, macOS and Linux appeared too, as real visitors' browsers would. A deny would break real visitors' service worker, so `/sw.js` is excluded.

Live test the same day: in a solved-challenge session, the rule logged a local Chrome's desktop requests without hints, and ignored its mobile requests without hints and its desktop requests with hints. curl's non-Chromium handshake did not match.

Limits:

- Automation that sets client-hint metadata with its override, or runs an unmodified browser, passes.
- Vercel records only a request's final action, so the log shows only requests that no later rule or managed ruleset challenges or denies. The deny rule above, when active, runs first, so the tripwire sees what that rule misses.
- A developer who overrides the User-Agent in DevTools without client hints matches, and so does an automated run that sets a custom User-Agent without client-hint metadata (a bare CDP override, Puppeteer's `setUserAgent(ua)`).

Checks:

- Under **Firewall → Traffic**, choose the rule and read its User-Agents, fingerprints, networks and paths. Set it to deny only when it has logged a real sample that is clearly the scraper (many residential networks, User-Agents rotating, `/favicon.svg` about as often as pages) and nothing that looks like a real visitor (a few IPs browsing ordinary pages, an in-app browser, a declared tool). With no matches, or too few to judge, it stays at log. Checks on 2026-11-09 and 2026-11-20 applied this test and kept it at log. Apart from `/sw.js`, the 2026-11-20 sample was at least 70 requests, a handful of page loads with their assets. Its User-Agents included declared `HeadlessChrome` tools and an embedded Electron browser (`T3CodeNightly`). The 2026-12-04 review kept it at log: after the `/sw.js` exclusion it logged 0–18 requests a day from 11-21 to 12-03, and the 24 hours to 12-04 15:00 UTC held 4 log actions by the rule (5 requests with the final action `log`; Chrome 122, 149 and 158, from four networks), too few to judge. The 2026-12-18 review kept it at log and moved the review to 2027-01-01. From 12-04 08:00 to 12-18 15:00 UTC 1,035 requests carried the rule's final action `log` (by request count). Its Firewall `log` actions per billing day sum to 803: 3–30 a day on 12-04..15, 438 on 12-16, 205 on 12-17 and 17 on the partial 12-18. The figures below come from separate breakdowns of the 1,035 requests; where they are joined, that is inferred from matching counts.
  - By User-Agent, 596 were one Linux Edge 155 string, and 181 one Windows Chrome 146 string. Two were a declared `HeadlessChrome/122` tool.
  - By network, 596 came from one academic network (CESNET), 82 from FDCservers.net and 79 from Datacamp Limited, both hosting networks. The other 278 came from 108 networks: 85 with one or two requests, and 23 with 3–25 (UAB code200 25, Web2Objects 23).
  - By digest, 596 were on `t13d1517h2_8daaf6152771_3cbfd9057e0d` and 314 on `t13d1516h2_8daaf6152771_d8a2da3f94cd`.
  - The 596 are most likely one cohort (inferred: three breakdowns share the count; how many clients is unknown). The per-day digest counts put all 596 `3cbfd9057e0d` requests with final action `log` on the 12-16 billing day, where the rule took only 438 `log` actions: requests outnumber actions here, as in the 11-20 entry. They were not in the past day's sample.
  - The `3cbfd9057e0d` digest ends in the extension hash of real Firefox (`t13d1717h2_5b57614c22b0_3cbfd9057e0d`), so it is most likely a Firefox TLS stack with a Chromium cipher list, and the Edge 155 string on it is not a real Edge handshake (inferred).
  - In the past day (24 hours to 14:59 UTC) 200 requests had final action `log` (191 Firewall `log` actions): 170 with the Windows Chrome 146 string, and 161 from FDCservers.net and Datacamp. In the 15:07 re-run its busiest paths were `/_vercel/insights/view`, `/api/v1/info`, `/search` and `/section/8`, then clusters of similarly named manuals (`j1939*`, `o2cb*`).
  - Neither large group is the residential, rotating scraper. `/favicon.svg` is not among the window's top 40 tripwire paths (the 40th has 3 requests). The sample includes a declared tool, plus current Chrome 158 (19 requests) that could be real visitors. The sample therefore fails the deny test.
- 2027-01-01: stays log, review moved to 2027-01-15 (config version 37). By request count it logged 902 requests from 12-18 08:00 to 2027-01-01 14:57 UTC, 6–158 actions a day, from 109 networks. The largest were Google LLC (111), UAB code200 (100), trafficforce (79) and GTT (76), not residential ISPs. `/favicon.svg` is not among the top 40 paths, and 26 requests claim Chrome 157 or later, which could be real visitors. The sample fails the deny test.
- Once it denies, set it back to log if a real visitor appears among its matches.
- To roll back, set the rule inactive or to log under **Firewall → Configure**.

## Other heavy traffic (2026-11-20)

These sources passed every rule above, and no rule targets them.

- **10-31 to 11-01 and 11-14 to 11-15:** a set of macOS User-Agents: Edge 148 (`Edg/148`) and Chrome 149 on `t13d1516h2_8daaf6152771_d8a2da3f94cd` and `t13d1517h2_8daaf6152771_b6f405a00624`, and Firefox 151 on Firefox's own handshake (`5b57614c22b0`).
  - On 11-01 and 11-02 the busiest network was `OCULUS NETWORKS INC`, with 47K requests, close to this User-Agent set's 50K. The two counts come from separate queries. The set's network on 11-14 and 11-15 was not checked.
  - Its User-Agents match their handshakes, so the impossible-User-Agent rule never matched it, and Bot Protection let it through.
  - On 11-15 it made about 50K of the 95K function invocations that Observability counted. Billing counted 191K invocations that day, about two per request.
- **11-02:** AhrefsBot (`t13d3112h2_e8f1e7e78f70_b26ce05bbdd6`, OVH) sent about 34K requests. It sent 13.9K more on 11-16 from `t13d3013h2_1d37bd780c83_8537cf56674e`; that day's network was not checked.
- **Since 11-09:** declared crawlers are a large share of allowed traffic:
  - SERankingBacklinksBot, first seen 11-08, sends up to 17K requests a day.
  - SemrushBot sends about 11K a day, and bingbot 3–12K.
  - ExaSearchBot sent 11.2K on 11-18, that day's top User-Agent.
- **11-17 and 11-18:** an evenly rotating User-Agent set sent about 1.0–1.2K requests per User-Agent, 6–7K a day. The set includes Chrome 99 on Android Pixel 6, Edge 99, iOS Safari 17.2, 18.0 and 18.4, and macOS Safari 18.0 and 26.0. It also appeared on 11-10 and 11-14 to 11-15.
- **New Chromium digest:** `t13d1516h2_8daaf6152771_e5627efa2ab1` had about 3.1K allowed requests a day on 11-17 and 11-18. On 2026-12-04 it had 123 allowed requests in the past day.

Decision, 2026-11-20: robots.txt disallows two SEO backlink crawlers, and nothing else changes.

- **Why these two.** In the 24 hours to 2026-11-20 20:32 UTC, 44,470 requests had the Firewall action `allow` (plus 393 `bypass` and 247 `log`). SERankingBacklinksBot sent 16,309 of them (Hetzner had the same count) and SemrushBot 10,631 (`SEMrush CY LTD` the same): 26,940, or 60.6%. The volumes since 11-09 above are similar. Both crawl for their companies' backlink tools (Semrush calls its index a "public backlink search engine index"). General web search and answer engines crawl with their own agents, which keep their access. How much function, CPU and Convex usage this saves is not measured; the 2026-12-04 review compares billing quantities.
- **Why robots.txt and not a rule.** Both document that they obey robots.txt. Semrush says it notices a change within an hour or 100 requests, and SE Ranking within a day. A crawler that stops asking sends no page requests, and the Firewall gets no new rule to maintain.
- **Kept:** bingbot (12,447 in the same window; it feeds Bing and the engines built on it), ExaSearchBot (243) and the answer engines. AhrefsBot (598; `OVH SAS` had the same count) stays too: [it also powers Yep](https://ahrefs.com/robot), a search engine. If its bursts (34K on 11-02, 13.9K on 11-16) grow, give it a `Crawl-delay`, which it obeys, rather than a `Disallow`. Put it in its own group that repeats `Allow: /` and `Disallow: /api/`, because a named group replaces the `*` group for that crawler.
- **Not targeted:** the macOS / `OCULUS NETWORKS INC` set was not among the window's top 25 User-Agents or networks. The evenly rotating set was still there at 61–73 requests per User-Agent (about 480 in total), against 1.0–1.2K per User-Agent on 11-17 and 11-18. Both have come in bursts of one or two days. If either returns at volume, the 2026-12-04 review weighs a rule for it.
- **Check:** at the 2026-12-04 review, first confirm that `https://betterman.sh/robots.txt` answers 200 and lists both names. Then query each crawler on its own: filter `vercel.request.count` on its exact User-Agent and group by `wafAction` only, so every request is counted. A top-25 User-Agent list can't show the drop, because its cutoff was 49 requests, and a breakdown by path stops at the query's row limit. The two User-Agents are `Mozilla/5.0 (compatible; SERankingBacklinksBot/1.0; +https://seranking.com/backlinks-crawler)` and `Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)`, for example `clientUserAgent:"Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)"`. If a version string has changed, filter the crawler's network (`asnName`) and group by User-Agent instead.
  - Count the page requests that reach the app: `allow`, `log` and `bypass`, minus the crawler's `/robots.txt` fetches from a second query that adds `AND requestPath:"/robots.txt"`. Those fetches are expected. The root-text bypass rule records them as `bypass`, and SemrushBot made 118 in the 24 hours to 2026-11-20 20:48 UTC. Challenged and denied requests never reach the app. Group the remainder by `requestPath` only to see what it is.
  - Consider a deny only if a crawler still sends a material number of such requests more than a day after the deploy. The custom rule denies its User-Agent unless the path is `/robots.txt`. Place it before the four bypass rules, because a bypass skips every later rule.
  - 2026-12-04, 24 hours to 15:00 UTC: `https://betterman.sh/robots.txt` answered 200 and listed both names. SERankingBacklinksBot sent 0 requests and SemrushBot 58, all `/robots.txt` (`bypass`), so neither sent a page request. Hetzner showed no SE Ranking User-Agent, and `SEMrush CY LTD` only SemrushBot's 58. No deny rule is needed.
  - Billing quantities (betterman, 08:00 UTC days): Function Invocations fell from 77.7K on 11-20 to 27.8–34.6K a day on 11-21..27, against the 11-13..19 median of 112.3K, and Fluid Active CPU from 0.55 to 0.24–0.29 h. They rose again to 41.6–74.9K and 0.36–0.59 h on 11-28..12-03, with AhrefsBot (14.2K requests on 11-30), more allowed traffic on `cb7bf5808d99` and, from 12-02, the old User-Agent set on `d8a2da3f94cd`.

Review, 2026-12-04: no rule targets the sources below.

- The evenly rotating set sent 2–14 requests per User-Agent in the past day. The macOS / `OCULUS NETWORKS INC` set did not return in the 2026-11-30 check: from 11-23 to 11-30 14:00 UTC, `OCULUS NETWORKS INC` sent 0 requests and the set at most 179 a day. ExaSearchBot sent 59 allowed requests in the past day. bingbot (5,789), Baiduspider (1,596) and AhrefsBot (888) led the declared crawlers' allowed requests; AhrefsBot sent 14.2K on 11-30.
- Two Chromium-cipher digests send traffic from at least 300 networks each (the query's row limit), led by residential ISPs, with almost no Web Analytics beacons, so they probably do not run the page's scripts: `t13d1517h2_8daaf6152771_3cbfd9057e0d` (about 4.8K allowed requests in the past day, nearly all claiming Firefox 155–156, which real Firefox cannot send on this cipher list) and `t13d1517h2_8daaf6152771_dcad5a053991` (about 4.6K, mostly Chrome 142–148). Their busiest paths had 64 and 42 requests, so both spread across many paths. A rule for either needs an owner decision.

Review, 2026-12-18: no rule targets the sources below. A rule for any of them needs an owner decision.

- **The macOS set returned on GTT.** From 12-04 08:00 to 12-18 15:00 UTC, `GTT Communications Inc.` sent 218,870 requests. 198,067 of them came on 12-07..09. Allowed requests per billing day were 76,538 on 12-07, 84,636 on 12-08 and 36,886 on 12-09, then 104–324 a day to 12-15, 5,532 on 12-16 and 11,981 on 12-17.
  - Its User-Agents are mostly the 10-31 macOS set (216,571 of 218,870): Edge 148 (92,317), Chrome 149 (72,383) and Firefox 151 (51,871).
  - Its digests: `t13d1516h2_8daaf6152771_d8a2da3f94cd` (130,460), the two `t13d1717h2_5b57614c22b0` Firefox digests (51,871), `t13d1517h2_8daaf6152771_b6f405a00624` (35,214), one request on `t13d1715h2_5b57614c22b0_a54fffd0eb61` and 1,324 on others.
  - Its busiest paths are `/section/*` listings (563 for `/section/3`), and the rest spreads across many pages.
  - The counts pair each User-Agent with a handshake of its own browser: Firefox 151 and the two `t13d1717h2_5b57614c22b0` digests both total 51,871 (inferred from separate breakdowns). Its Edge 148 and Chrome 149 User-Agents do not match the deny rule's regex. Its Firefox 151 User-Agent does, but those requests are most likely on Firefox's own digests rather than the rule's `d8a2da3f94cd` digest (inferred from the pairing above). Observed: the deny rule denied none of GTT's requests. No rule targets the set. In the past day GTT sent 7,725 of the Chrome 149 string's 7,754 requests on `d8a2da3f94cd` and 2,676 of the Edge 148 string's 2,801; the 14-day files have no network split of the set. In the window GTT's requests by final Firewall action were 0 `deny`, 64 `challenge` and 12 `log` (the tripwire).
  - On the same billing days, betterman's billed Function Invocations were 209.7K on 12-07 and 212.1K on 12-08, against 48.0K on 12-06, and its daily cost $0.58 and $0.62 against $0.28.
- **macOS Chrome 142 from RCN.** In the past day a macOS Chrome 142 string sent 2,725 allowed requests on `t13d1516h2_8daaf6152771_d8a2da3f94cd`, and `RCN` sent 2,345 of that User-Agent's 3,016 requests there.
- **ExaSearchBot surged.** It sent 3–126 allowed requests a day from 12-04 to 12-15, then 4,630 on 12-16, 2,420 on 12-17 and 9,640 on 12-18 by 15:00 UTC (10,195 in the 24 hours to 14:59 UTC, 11,094 in a re-run to 15:07 UTC). It is one of the answer-engine crawlers the 11-20 decision kept.
- **The two Chromium-cipher digests from 12-04: allowed traffic fell as challenges rose.** No custom rule challenges them, so the challenges come from a managed or system rule (inferred: Bot Protection or DoS mitigation). Beacon counts below include every Firewall action. The per-day figures come from the top 60 digest-and-action rows of each day (cutoff 10–12 requests on 12-04..07), so they are estimates: small action counts below the cutoff are missing.
  - `3cbfd9057e0d` sent 1,670–3,208 requests a day on 12-04..07; those rows show no challenges, and nearly all were allowed. On the full days from 12-08 it sent 340–6,009 a day, 53–68% challenged except 12-08 (20%) and 12-16 (17%, when 596 were logged), and 117–1,931 allowed. Beacon requests were 0–0.6% of its requests on full days (2 of 142 on the partial 12-18), and in the 15:07 re-run all 8 were allowed. Its Firefox 155, 156 and 162 User-Agents (the 15:07 re-run's top rows) still claim Firefox on a Chromium cipher list.
  - `dcad5a053991` sent 2,934–3,467 requests a day on 12-04..07, 27–37% challenged. On the full days from 12-08 it sent 1,682–6,135 a day, 48–79% challenged, and 373–1,793 allowed. Beacon requests were 22.6–30.1% of its requests on 12-04..08 and 2.6–14.7% after. This differs from the 12-04 entry's "almost no Web Analytics beacons", whose window (24 hours to 12-04 15:00 UTC) and most likely its action filter (allowed traffic) differ. In the past-day re-run to 15:07 UTC at most 2 of its 312 beacon requests were allowed (`/_vercel/insights/view` is not among its top six allowed paths, whose sixth row has 2), so nearly all were challenged.
- **Billing (betterman, 08:00 UTC days):** 64.4K Function Invocations on 12-04, 47.5–48.0K on 12-05..06, 134.5–212.1K on 12-07..09, then 64.9–117.9K a day on 12-10..17. Fluid Active CPU was 0.44–1.35 h a day and daily cost $0.26–0.66.

Review, 2027-01-01: no rule targets the sources below. A rule for any of them needs an owner decision. Window: 12-18 08:00 to 2027-01-01 14:57 UTC.

- **New: Linux Chrome 152 from DigitalOcean.** `Mozilla/5.0 (X11; Linux x86_64) … Chrome/152.0.0.0` sent 7,658 allowed requests in the past day, 7,584 of them from `DigitalOcean, LLC`, on `cb7bf5808d99` and its resumed-connection digest `e2d80978ab2e`. It solves the challenge and runs the page's scripts.
  - On `cb7bf5808d99` it sent 3.7–4.3K allowed requests a day on 12-18..20, none on 12-21..23, then rose from 125 on 12-24 to 6,183 on 12-31. It was active before the Windows Chrome deny, and it comes from one hosting network, so it is not clearly the residential scraper in a new form. The link stays possible: DigitalOcean also sent 11,421 of the requests the Windows Chrome deny stopped.
  - It sent 1,203 of the 1,290 allowed Web Analytics beacons in the past day. At $0.03 per 1,000 events that is about $0.04 a day, but most recorded page views are again automated.
- **Amzn-SearchBot is now the largest allowed source:** 0.9K allowed requests on 12-18, 11,495 on 12-31, mostly `/man/*` pages and 2,668 of their `/og` images in the past day.
- **The macOS set on GTT continues at a low level.** `GTT Communications Inc.` sent 68,778 requests, 61,760 with the Chrome 149, Edge 148 and Firefox 151 strings, and 1.9–8.4K allowed a day. No burst like 12-07..09.
- **ExaSearchBot burst and stopped** (counted on Amazon's network)**:** 51,711 allowed requests on 12-18, 8,495 on 12-19, 29–274 a day on 12-20..29, about 1.1–1.2K on 12-30..31.
- **macOS Chrome 142 from RCN continues:** 26,029 requests on `d8a2da3f94cd`, 1,736 in the past day.
- **The two Chromium-cipher digests peaked on 12-20 and fell:** they had 2,822 and 2,616 allowed requests that day. On 12-31 `3cbfd9057e0d` had 190 allowed requests and `dcad5a053991` 582, with 438 and 2,306 challenged.
- **Billing:** see the table in the Windows Chrome deny section. Team CDN Requests averaged 40.5K a day on 12-23..31 (32.2–51.3K); see Flat Rate CDN in `vercel-ops.md`.

## Search index cost

`manPageSearchDocuments` has a Convex search index over `descNorm`, the one-line NAME description. It is read only when a query does not fill from the name-prefix indexes. Body full-text search was retired because each query scanned the corpus; descriptions are a few dozen characters, so this index stays bounded. If the Convex dashboard shows `queries:search` reading more bytes per call than `queries:listSection`, drop the `search_desc` index before anything else.
