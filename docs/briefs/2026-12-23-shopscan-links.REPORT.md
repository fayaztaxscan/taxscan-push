# REPORT: shopscan-links (brief 2026-12-23-shopscan-links, including Follow-up 1)

- **Branch:** `build/shopscan-links` (base `origin/develop` ce81d63; Follow-up 1 read from 2d60874, so this branch does not contain the newer brief text).
- **Code commit:** e1fc8fd

## Before release (planning)
- **Migration:** `20261223075720_shopscan_links_cancel`, additive only: `CampaignStatus.CANCELLED`, `AuditAction.CAMPAIGN_CANCELLED`, `Campaign.notSentReason` (nullable text). The new column is needed so publishers can see "Not sent: the page was not found".
- **No new flag or env variable.** The dead-page check uses the existing `LINK_CHECK_ENABLED`.
- The code default and `.env.example` for `ALLOWED_PUSH_HOSTS` now include `shopscan.in` and `www.shopscan.in`; `shop.taxscan.in` is kept, as the brief says.
- Admin guide is now v2.54.

## What changed
- `src/lib/urlAllowlist.ts`: `isDoubledUrl`, `isMovedShopUrl`, `toNewShopUrl`, the two messages; `isAllowedPushUrl` refuses a doubled link (also in permissive mode).
- `src/routes/api.ts`: both send doors give the message (400, also in `message`); `/send` answers 410 `dead_link` after the duplicate check; `POST /campaigns/:id/cancel`; "Schedule again" rewrites the old shop host; Push now uses the shared page check.
- `src/services/linkCheck.ts` (new): the one `isPageGone` helper (Compose, sweeper, Push now). The pacer keeps its own block, unchanged.
- `src/services/sweeper.ts`: page check after the claim; EXPIRED + `notSentReason`, audit row, one email to the creator after the other due pushes; `dead_link=` in the tick line. The quiet-hours defer now writes only while the row is still SCHEDULED.
- `src/routes/digestAds.ts`, `src/services/digest/ads.ts`: a new ad or changed link on the old shop is refused; unchanged links save; doubled message; host list in the error text.
- `src/services/social/allPushes.ts`, `storePage.ts`, `linkedin/image.ts`: shopscan.in product links and pictures; `www` is built and fetched on the bare host.
- `src/services/reports.ts`: shopscan.in is not an article.
- `src/services/metrics.ts`: campaign rows carry `url` and `notSentReason`.
- `admin/`: empty link box and on-screen link messages (`composables/pushLink.ts`), link / Open / Copy / Cancel in campaign details, CANCELLED badge, Activity filter, Ads help line.
- `docs/`: admin guide, the three posting docs. `public/sw.js` and `public/taxscan-push.js` untouched.

## Other `shop.taxscan.in` / "academy or shop" host rules found (grep of `src`, `admin/src`)
- `env.ts` allowlist default: hosts added.
- `allPushes.ts` `STORE_PATHS`: shopscan hosts added, old host kept.
- `linkedin/image.ts` `IMAGE_HOSTS`: added.
- `reports.ts` `NON_ARTICLE_HOSTS`: added.
- `digest/ads.ts` error text, `Ads.vue` and `Compose.vue` help lines: now say shopscan.in.
- Comments only (no rule): `linkedin/worker.ts`, `facebook/worker.ts`.
- `digest/templates.ts`: sample link is academy, no change.
- `whatsapp/reposts.ts` message "not a section page, academy or shop": a taxscan.in-article-only rule, no change.

## Acceptance test 10: campaign status
- Screens: Campaigns badge and Status sort, campaign details Status tile (CANCELLED badge style added). Activity shows actions (CAMPAIGN_CANCELLED added). The Compose banner only says Scheduled / Dispatched.
- Queries that select by status SENT / DRAFT / SCHEDULED (sweeper, pacer queue, stranded claims, social workers, WhatsApp queue and ad report, Today, digest candidates) exclude CANCELLED by construction.
- Status-blind queries changed to leave CANCELLED out: pacer morning backfill, poller duplicate-title guard (a cancelled push never went out), WhatsApp Premium article list and repost search (both also leave out `notSentReason` rows).
- Status-blind and left alone: coverage reports and the digest's capture history (a cancelled or not-sent push of an article still counts as a capture, merged by article id); campaign lists (show it); title look-ups.

## Acceptance tests
| # | Result | Where |
|---|---|---|
| 1 doubled links | PASS | shopscanLinks |
| 2 shopscan.in product on LinkedIn, Facebook, Telegram, WhatsApp | PASS (builders and picture rules; no live post) | shopscanLinks |
| 3 old shop refused | PASS | shopscanLinks, digestAds |
| 4 existing ad renders / saves; scheduled shop push sends and lists | PASS | digestAds, shopscanLinks |
| 5 Schedule again | PASS | shopscanLinks + browser |
| 6 Compose empty, again after send | PASS | browser |
| 7 details link, Open, Copy, 390 px | PASS (browser; Open's attributes checked, not clicked) | screenshots |
| 8 cancel, race, 401 | PASS | shopscanLinks |
| 9 not an article | PASS | shopscanLinks |
| 10 statuses | PASS (list above) | |
| 11 410, no row, same id works | PASS | shopscanLinks |
| 12 fail-open | PASS | shopscanLinks |
| 13 sweeper dead link, one email | PASS | shopscanLinks |
| 14 setting off | PASS | shopscanLinks |
| 15 pacer / Queue / Review link tests unchanged | PASS | full suite |

## Test results
- tsc: `npx tsc -p tsconfig.json --noEmit` clean. Lint: `npm run lint` exit 0. `npm run build:admin`: `✓ built`.
- New: `shopscanLinks` `Tests: 24 passed, 24 total`; `pushLinkView` 15 tests (in the full suite).
- Full suite (brief says yes): `Tests: 1 failed, 3854 passed, 3855 total`. The one failure is known-flaky digestRetention "EmailEvent fold"; alone: `Tests: 6 passed, 6 total`.
- Browser (ui-developer, headless Chrome, 1280 px and emulated 390 px; mock sender, local 404 page): no page errors. Screenshots in the session scratchpad `shots/`.

## Existing tests changed (they asserted the old rules)
- `socialAllPushes`: image host list now has shopscan.in.
- `security`: the accepted shop URL is now shopscan.in.
- `digestOldFormat`: the ad body used to create ads links to shopscan.in.

## Deviations / choices
- Compose: the `keepRequestIdOnce` workaround is gone. The link now empties after a send (which resets the one-time id anyway) and Send is disabled. Pasting the same link again and confirming sends again. A failed or unanswered send keeps link and id, as before.
- Cancel of an unknown id answers 409 too (the brief's rule: count 0 → 409).
- Follow-up 1's "one helper": the pacer was not moved onto it, to keep its behaviour and log line unchanged.

## Worth knowing
- Campaigns sorts by Pushed by default, so scheduled rows sit at the bottom; the guide says sort by Status. A "Scheduled" filter would be a useful follow-up.
- `whatsapp/premium` and the reports are status-blind by design (they list captures), which is why the filters above were needed.
- `gen:vapid` needs `npm ci` first; BUILD-SESSION §1 lists them in the other order.

## Agents
- `ui-developer`: the admin screens, guide and browser check.

## Clean-up (planning, after merge)
```sh
git worktree remove ../taxscan-push-worktrees/shopscan-links
dropdb taxscan_push_build_shopscan_links; dropdb taxscan_push_build_shopscan_links_shadow
git branch -D build/shopscan-links; git push origin --delete build/shopscan-links
```
