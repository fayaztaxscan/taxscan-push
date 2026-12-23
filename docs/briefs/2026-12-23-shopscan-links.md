# Brief: shopscan.in as the shop, no doubled links, URL on campaign details, cancel a scheduled push

- **Date / name:** 2026-12-23-shopscan-links  →  branch `build/shopscan-links`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first)

## Goal
The shop is `shopscan.in` everywhere. A doubled link can't be sent. Staff can see a push's link in its details and cancel a scheduled push.

## Why (owner, 2026-12-23)
> "Recently we had moved shop.taxscan.in to shopscan.in. And this is causing a problem."
> "Can we show the URL here?" (campaign details pop-up)
> "We can stop allowing posting with shop.taxscan.in going forward."

Four pushes (7 Oct, 22 Dec x2, 23 Dec) went out as `https://www.taxscan.in/https://shopscan.in/products/...` (or `.../https://shop.taxscan.in/...`)
and open a 404. A fifth, scheduled, had to be corrected in the database because nothing in the app can edit or cancel it.
Likely cause: Compose pre-fills the link box with `https://www.taxscan.in/` (`Compose.vue:45`) and staff paste after it. The allowlist
looks only at the host, so it passes.

## Scope
**In:**
1. **Doubled links refused.** `isAllowedPushUrl` (`src/lib/urlAllowlist.ts`) returns false when the PATH contains `http:/` or `https:/`
   (any case, also percent-encoded `%3A`). A URL in the QUERY stays allowed. `/api/send` and `/api/send/test-device` answer 400 with a
   message of its own: "This link has two addresses joined together. Clear the box and paste only the page's own link."
2. **Compose link box starts empty** (placeholder kept), including after a successful send. Show the doubled-link and old-shop messages
   next to the box before sending; the server check stays the authority.
3. **`shopscan.in` is the shop.**
   - `STORE_PATHS` (`allPushes.ts`): `shopscan.in` and `www.shopscan.in`, `/products/<slug>`, kind `product`. `www.shopscan.in` 301s to
     `shopscan.in` and the card fetch follows no redirect, so the `www` form must be fetched on `shopscan.in`.
   - `IMAGE_HOSTS` (`linkedin/image.ts`): add `shopscan.in` (its og:image:secure_url is `https://shopscan.in/cdn/shop/files/...`).
   - `NON_ARTICLE_HOSTS` (`reports.ts`): shopscan.in links are not articles.
   - Code default and `.env.example` for `ALLOWED_PUSH_HOSTS`: add both hosts. Production already has them (set 23 Dec).
   - Grep for every other `shop.taxscan.in` / "academy or shop" host rule in `src` and `admin/src`, and list each one in the REPORT.
4. **`shop.taxscan.in` refused for anything new:** `/api/send` (now or scheduled), `/api/send/test-device`, creating an ad, and changing an
   ad's link. Message: "The shop has moved. Use shopscan.in instead of shop.taxscan.in."
   Keep recognising it for what already exists: past pushes, their WhatsApp / social rows and `/go/` links, scheduled rows, and existing
   ads, which must still render. So do NOT take it out of `ALLOWED_PUSH_HOSTS` and do NOT refuse it in `isAllowedPushUrl`.
   "Schedule again" (`compose-copy`) pre-fills an old shop link with the host changed to `shopscan.in` (same path and query).
5. **Campaign details show the link:** `listCampaigns` returns `url` (already selected); `CampaignDetail.vue` shows it in full (wraps,
   readable at 390 px) with **Open** (new tab, `rel="noopener"`, http/https only) and **Copy**. This is the stored link, without our UTMs.
6. **Cancel a scheduled push:** `POST /api/campaigns/:id/cancel`, any signed-in user or the bearer (same gate as `/send`).
   - One atomic `updateMany`: `status='SCHEDULED'` AND `scheduledAt` not null → `CANCELLED`. Count 0 → 409 `not_cancellable`, "This push has
     already started or was sent." It must be safe against the sweeper's claim: exactly one of the two wins.
   - A pacer claim (SCHEDULED with `scheduledAt` null) can never be cancelled here.
   - Audited as `CAMPAIGN_CANCELLED`; add it to the Activity filter.
   - Button in the campaign details, only for a scheduled push, with a confirm step (Cancel focused, as in `ConfirmPush.vue`).
   - A cancelled push is never sent, posted to social, listed for WhatsApp, or picked up by the pacer or backfill.
7. Text: Compose help line, Ads help line, the ad link error, and the admin guide (version bump).

**Out (do not build):**
- Editing a scheduled push (cancel, then "Schedule again").
- Automatic repair of doubled links; changing past rows; deleting social posts.
- Checking that a link opens before sending.

## Acceptance tests
Each one must PASS in the REPORT.
1. `https://www.taxscan.in/https://shopscan.in/products/x`, the `http:` form and the `%3A` form → 400 on both send doors, no campaign row.
   `https://www.taxscan.in/a/b?next=https://x.com` → accepted.
2. `https://shopscan.in/products/x?utm_source=a` → accepted, kind `product`, posts on LinkedIn, Facebook, Telegram and WhatsApp with the page's
   picture where the channel uses it. The `www.` form gives the same result.
3. A new push, test push, new ad or changed ad link on `shop.taxscan.in` → 400 with the "has moved" message.
4. An existing ad on `shop.taxscan.in` still renders in both digests, and can be saved when its link is unchanged. A past or already
   scheduled shop push still sends, posts and lists.
5. "Schedule again" on an old shop push pre-fills `shopscan.in` with the same path and query.
6. Compose opens with an empty link box and Send disabled; it is empty again after a successful send.
7. Details show the full link; Open and Copy work; no sideways scroll at 390 px (browser check, screenshots).
8. Cancel: a scheduled push → CANCELLED + one audit row, and the next sweeper tick sends nothing. Sent / draft / pacer-claimed → 409, unchanged.
   Cancel racing the sweeper → exactly one wins. Signed out → 401.
9. Reports: a shopscan.in push is not counted as an article.
10. Every place that switches on campaign status handles CANCELLED (list them in the REPORT).

## Files
- `src/lib/urlAllowlist.ts`, `src/lib/env.ts`, `src/routes/api.ts`, `src/services/metrics.ts`, `src/services/reports.ts`,
  `src/services/social/allPushes.ts`, `src/services/social/storePage.ts`, `src/services/linkedin/image.ts`, `src/services/digest/ads.ts`,
  `prisma/schema.prisma` + one migration
- `admin/src/views/{Compose,Ads,Campaigns,Activity,Guide}.vue`, `admin/src/components/CampaignDetail.vue`
- Tests: a new `src/__tests__/shopscanLinks.test.ts` + the existing files these rules touch

## Constraints
- Flag: no flag. These are corrections to checks and one staff action; nothing sends on its own.
- Migrations: additive only, one: `CampaignStatus.CANCELLED` and the audit action `CAMPAIGN_CANCELLED`.
- Full suite: yes (schema + send path).
- UI items go to the `ui-developer` agent.
- `public/sw.js` and `public/taxscan-push.js` untouched.
- Docs that ship with it: admin guide; `docs/LINKEDIN_POSTING.md`, `FACEBOOK_POSTING.md`, `TELEGRAM_POSTING.md` where they name the shop host.

## Context the builder needs
- `SOCIAL_ANY_LINK_FROM` is on in production, so before this build a shopscan.in product already posts as kind `page`, without the page's picture.
- `sweeper.ts` claims with SCHEDULED → DRAFT; the pacer uses SCHEDULED with `scheduledAt` null plus `claimedAt`.
- `EXPIRED` already means archived or dead link, so don't reuse it for a cancel.
- After release, planning has the two active shop ads moved to shopscan.in. Taking `shop.taxscan.in` off the live setting is a later step.

---

## Follow-up 1 (owner yes, 2026-12-23): check that the page exists on Compose sends
Replaces the last "Out" line above ("Checking that a link opens before sending").

**Why:** all four doubled-link pushes opened a 404, and `HEAD` on such a link answers 404 (checked live 23 Dec, on taxscan.in, academy and
shopscan.in). The pacer and both Push now doors already run this check; Compose and the sweeper don't.

**In:**
1. **When someone presses Send or Schedule** (`POST /api/send`, immediate AND future): run the existing `isUrlDeadDefault`, behind the
   existing `LINK_CHECK_ENABLED` (on in production) and the existing `opts.linkCheck` / `opts.isUrlDead` test hooks. Dead → **410 `dead_link`**,
   "This page was not found, so nothing was sent. Check the link and try again."
   - Order: validation, then the `duplicate_send` check, then this check, then create / dispatch. A refusal creates no campaign and does not
     use up the `clientRequestId`: correcting the link and pressing again works.
   - Compose keeps everything the sender typed, picture included, and shows the message by the link box.
   - `/api/send/test-device` is not checked.
2. **Just before a scheduled push goes out** (`sweeper.ts`): after the atomic claim, before `executeCampaign`. Dead → status `EXPIRED`, nothing
   sent, no social / WhatsApp rows, one audit row (`CAMPAIGN_DISPATCH_FAILED`, reason `dead_link`), counted separately in the tick log line.
   - One email to the person who scheduled it (the internal ElasticEmail channel, as other staff alerts): title, link, planned time, "It was
     not sent because the page was not found." A failed email never affects the sweep. No sender on the row → log only.
   - Campaign details show "Not sent: the page was not found" for such a push, to publishers too (they can't read the audit log), so the
     reason must reach `CampaignDetail.vue` without the audit list. If that needs a column, put it in this brief's one migration.
3. **Fail-open everywhere:** only 404 / 410 stops a push. A timeout, network error, 5xx, 403 or a check that throws → it goes out as normal.
   Breaking and Force are checked too: they skip limits, not a missing page.
4. One shared helper for "is this page gone" rather than a fourth copy of the pacer's block. Pacer, Queue, Review and digest behaviour must not
   change.
5. Admin guide: one line on this.

**Extra acceptance tests:**
11. `/api/send` immediate, Breaking, Force and scheduled with a dead link → 410, no campaign row, nothing sent; the same `clientRequestId` with a good link → sent.
12. Check times out / 500 / 403 / throws → sent as normal, on both Compose and the sweeper.
13. Sweeper with a dead link → EXPIRED, 0 pushes, no social or WhatsApp rows, one audit row, one email to the creator; the other due pushes in the same tick still go.
    Email failure → same result, no crash. The next tick sends no second email.
14. `LINK_CHECK_ENABLED` off → today's behaviour on both.
15. Existing pacer / Queue / Review link-check tests pass unchanged.
