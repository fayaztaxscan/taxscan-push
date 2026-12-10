# Brief: WhatsApp lists never hang — batch the tracked-link work, time-limit the lists, log slow loads

- **Date / name:** 2026-12-10-whatsapp-lists-speed  →  branch `build/whatsapp-lists-speed`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first).

## Goal
The WhatsApp Premium Group, Channel and device lists answer quickly even on a cold database, never hang, and say so in the log
when a load is slow.

## Why (owner, 10 Dec 2026)
> "I see that it is taking a while to load tabs in social. Is this an architectural issue?" → "go ahead with recommendation".
> Planning measured prod ~10 min after PR #132 (Stage B) went live: `GET /api/whatsapp/premium` stalled **30–45 s twice with no
> reply**; `GET /api/whatsapp-devices/me` took 5 s once. A minute later every Social endpoint answered in 0.3–0.6 s (3 runs each).
> No error or restart in the logs. Suspect: the first load after release runs `ensureAdLink()` (`src/services/whatsapp/adLinks.ts`)
> once per promo, sequentially (findUnique → create → retry loop), plus `promoText`/`listRefOfKey` per row and several follow-up
> queries (`openAgainOf`, `promoImageUrls`, `articlesSinceAd`, `lastAgainPostedOf`) awaited one after another, on a cold cache.

## Scope
**In:**
1. **Batch tracked links:** a `ensureAdLinks(pairs: {campaignId, listKey}[])` that does ONE `findMany` for the existing links, ONE
   `createMany({ skipDuplicates: true })` for the missing ones (fresh random codes), then ONE `findMany` to read back the winners
   (race-safe: a concurrent creator's code wins, never two codes per pair; a code collision is retried for the losers only, max 3
   rounds). Use it in Premium, device lists and the WhatsApp-only repeat path; keep `ensureAdLink` as a thin wrapper.
2. **No per-row lookups:** resolve the list ref (device slug) once per request, not per row; build promo texts from the batch map.
3. **Parallel follow-ups:** independent queries in `getPremiumList` and the device list (`openAgainOf`, `promoImageUrls`,
   `articlesSinceAd`, `lastAgainPostedOf`, marks) run with `Promise.all`.
4. **Time limit:** each of these list endpoints (`/api/whatsapp/queue`, `/api/whatsapp/premium`, `/api/whatsapp-devices/me`,
   `/api/whatsapp-devices/:id/list`, `/plan`) answers within **15 s**: on overrun → `503 { error: 'list_slow' }` and the screen shows
   "Taking too long — tap Refresh" (useApi already retries GETs on 503; make sure it doesn't triple the wait: one retry max here).
   Implement as a per-request deadline that aborts further work (no orphaned writes half-done: link creation is idempotent anyway).
5. **Slow-load log:** one line when a list takes > 2 s: `[whatsapp] slow list=<premium|channel|device|plan|me> ms=<n> rows=<n>`
   (no ids, no titles). So planning can watch it for a day.
6. Check indexes for the queries these lists run (Campaign by createdAt/portal, `WhatsAppGroupPost.articleKey`,
   `WhatsAppDevicePost (deviceId, key)`, `WhatsAppAdLink (campaignId, listKey)` PK); add an index only if EXPLAIN on a
   realistic test dataset shows a seq scan that matters — additive migration, say why in the REPORT.

**Out:** UI redesign; caching list responses (marks must show at once); the reports/Discover paths.

## Acceptance tests
1. `ensureAdLinks` with 10 new pairs = 3 queries total (assert via a query counter or mock), all pairs get codes; two concurrent
   calls for the same pairs end with exactly one code per pair.
2. Premium list with 6 promos + 40 articles on an empty link table: query count bounded (state the number) and ≤ the old path's;
   output identical to before (golden on text/order/ad card).
3. A forced slow dependency (inject a delay > 15 s in tests) → 503 `list_slow` within ~15 s; the screen shows the line; no retry
   storm (≤ 1 retry).
4. Slow-load log line appears above 2 s and carries no ids/titles.
5. tsc, lint, touched area tests (whatsapp*, social*, devices*), and the **full suite** (touches `useApi` if the retry rule changes;
   otherwise area tests are enough — say which).

## Constraints
- Flag: none (a performance fix of live code). Migrations: only an additive index if justified.
- Behaviour must not change: same rows, order, texts, links (`/go/` codes of existing pairs unchanged).
- No personal data in logs.

## Context the builder needs
- Stage B code: `adLinks.ts`, `promos.ts`, `premium.ts`, `devices.ts`, `pushRows.ts`, `reposts.ts`, `promoAgain.ts`;
  routes `src/routes/whatsapp.ts`, `src/routes/whatsappDevices.ts`.
- `useApi` (admin) has the shared timeout/retry; 15 s GET timeout today.
