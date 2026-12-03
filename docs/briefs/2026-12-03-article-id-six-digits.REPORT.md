# REPORT: 2026-12-03-article-id-six-digits

- **Branch:** `build/article-id-six-digits` (base `origin/develop` 4b73404)
- **Code commit:** `a7766a7` fix(articles): an old taxscan article id is 6+ digits, one shared ARTICLE_ID
- **Pushed:** NO. Run as an agent build session, so both commits are LOCAL only (agents never push). The planning session reviews and merges.

## Files changed
- `src/services/reports.ts`: `ARTICLE_ID` is now `export const ARTICLE_ID = /-(\d{6,})$/`. Its comment gives the real id range (202,526–1,452,282, prod check 3 Dec) and names the three users. `articleKey` is otherwise unchanged.
- `src/services/reads.ts`: the local `TRAILING_ID` (`\d{4,}`) is removed. `externalIdOfPath` uses the imported `ARTICLE_ID`.
- `src/services/whatsapp/postText.ts`: the local `TRAILING_ID` (`\d{4,}`) is removed. `articleContentOf` uses the imported `ARTICLE_ID`, and its doc comment now says "6+ digits".
- `src/__tests__/reports.test.ts`: 2 new `articleKey` cases.
  - `…-act-1961`, `…-gst-2024` and `…-12345` slugs are keyed by URL, so two such articles get two keys.
  - `…-1452282` (also with a trailing slash) and `…-202526` still key as `article:<id>`.
- `src/__tests__/readsCms.test.ts`: `externalIdOfPath` cases added for `…-act-1961` → null, `…-12345` → null and `…-202526` → `202526`. The "fewer than 4 digits" comment now says 6.
- `src/__tests__/whatsappPostText.test.ts`: one pinned expectation changed (see Deviations), plus these new cases:
  - `…-gst-2024` → the slug;
  - `…-202526` → `202526`;
  - a one-segment `/gst-2024` → null;
  - a new G2 case: the built post's `utm_content` for `…-gst-2024` is the slug.

## Migrations / flags
None. No flag: this is a bug fix to a computed key.

## Test results (verbatim)
- tsc: `npx tsc -p tsconfig.json --noEmit` printed nothing (exit 0).
- lint: `eslint "src/**/*.ts"` printed nothing (exit 0).
- Area run 1: `src/__tests__/(reports|reads|whatsapp|linkedin|facebook|telegram)` (includes readsReport*):
  `Test Suites: 22 passed, 22 total` / `Tests:       617 passed, 617 total`
- Area run 2: `src/__tests__/(digest|social|campaignChannels)` (`social*` and `campaignChannels` also call `articleKey`, so I added them):
  `Test Suites: 36 passed, 36 total` / `Tests:       1300 passed, 1300 total`
- The new tests are inside the area runs above. No flaky re-runs were needed.
- Full suite: not run. The brief says `Full suite: no`, and no shared foundation was touched.

## Acceptance tests
1. **PASS.** The constant is defined once, in `src/services/reports.ts:353`, and imported by `src/services/reads.ts:4` and `src/services/whatsapp/postText.ts:3`. `articleKey` uses it at `reports.ts:361`.
2. **PASS.** The brief's cases pass. All existing reports / reads / readsReport / WhatsApp / LinkedIn / Facebook / Telegram / digest / social tests pass. Exactly one existing expectation pinned a 4-digit id: `whatsappPostText.test.ts` G4, `articleContentOf('https://taxscan.in/gst/x-1234')` was `'1234'` and is now `'x-1234'`. That is the intended change: the tail is part of the slug, and the URL is still an article because it has two segments. Several other tests use 4–5 digit tails in URLs (`linkedinPost` `x-1234`, `socialComposeSkip` `some-story-1234`, `linkedinAcademy` `some-ruling-12345` / `default-wired-90001`). None of them asserts the id, so they pass unchanged.
3. **PASS.** No `\d{4,}` id regex is left in `src/`:
   ```
   $ grep -rnE '\\d\{4,\}|\[0-9\]\{4,\}' src --include=*.ts | grep -v __tests__
   (no output)
   ```
   Two related regexes remain. Both are **5+**, not 4+, and both are out of scope ("no other change to … reads joins"):
   - `src/services/readsReport.ts:41` `ARTICLE_PATH_RE = '-\\d{5,}/?$'` (SQL)
   - `src/services/readsReport.ts:319` `ARTICLE_ID_PATH_RE = /-\d{5,}$/` (`isArticlePath` / `titleFromPath`)

   With these, a 5-digit tail such as `…-12345` still counts as an "old id" path in the Reads / Surfaces screening and in titleFromPath's id-dropping. That affects screening and pseudo-titles only, never identity. **Suggestion:** a later brief could point both at `ARTICLE_ID`'s 6+ rule.

## Can a live unique key now let one old article post twice? YES, in one narrow window. It can't be checked without prod.
How the stored keys behave:
- **LinkedIn (Taxscan page) and Facebook (Taxscan page): real risk.** Each tick, the workers read every SENT campaign with `lastSentAt >= postFrom`, with no age limit.
  - A push sent after the page's ALL_PUSHES_FROM (4 Nov 10:26:26Z) is keyed `push:<id>:<ts>`, so this change doesn't touch it.
  - A push from the "today's rule" window is keyed by `articleKey()`. Those windows are LinkedIn Taxscan 2 Nov 10:26:27Z → 4 Nov 10:26:26Z and Facebook Taxscan 3 Nov 11:59Z → 4 Nov 10:26:26Z.
  - Take an affected URL that was pushed in such a window and already has a `LinkedInPost`/`FacebookPost` row under `article:<4–5 digits>`. After deploy, its key becomes the full URL. `have` does not contain that key, and the follow-up-1 `handled` guard only looks at `push:` rows. So the next tick would **post it again**, with no age limit.
  - The same applies when two affected articles had merged into one key and only one of them posted: the other would now post, late.
  - LinkedIn Academy, Shopscan, FB Academy/Shopscan and Telegram are not affected. Their go-live times are after their all-pushes times, or they key by `pushKey` only (Telegram).
- **WhatsApp channel (`WhatsAppPost`):** articleKey rows only exist for pushes from before 5 Nov 16:14 IST, and the queue lists only its recent days. An old row cannot come back. No risk.
- **WhatsApp Premium group (`WhatsAppGroupPost`, unique `articleKey`):** the list covers the last 48 h of captures only. An affected article captured within 48 h of deploy and already marked under `article:NNNN` would show as To do again. Posting there is manual, so the worst case is one confusing row.
- **DigestItem:** the builder's "already sent in a past run" check reads stored `articleKey`s. An affected article stored as `article:NNNN` in a past run would no longer match. It could appear once more, but only if it is still a candidate (recent capture). Low risk.
- **A side effect on the "is it an article" rule:** a ONE-segment taxscan URL ending in 4–5 digits (`taxscan.in/budget-2024`) is no longer an article (`articleContentOf` → null). Under SOCIAL_ANY_LINK_FROM it now counts as a site page, and it still posts under the every-push rule. Under the old today's rule it simply stops being a candidate, so it cannot double-post.

**Read-only check for the planning session to run before deploy.** If the first two counts are 0, there is no double-post risk:
```sql
SELECT 'linkedin' t, page, "articleKey", status::text, "createdAt" FROM "LinkedInPost"  WHERE "articleKey" ~ '^article:[0-9]{4,5}$'
UNION ALL SELECT 'facebook', page, "articleKey", status::text, "createdAt" FROM "FacebookPost" WHERE "articleKey" ~ '^article:[0-9]{4,5}$'
UNION ALL SELECT 'wa', portal, "articleKey", status::text, "createdAt" FROM "WhatsAppPost" WHERE "articleKey" ~ '^article:[0-9]{4,5}$'
UNION ALL SELECT 'wa-premium', '', "articleKey", status::text, "createdAt" FROM "WhatsAppGroupPost" WHERE "articleKey" ~ '^article:[0-9]{4,5}$';
-- and the 10 URLs inside the two today's-rule windows:
SELECT id, url, "lastSentAt" FROM "Campaign" WHERE status='SENT' AND url ~ '-[0-9]{4,5}/?$'
  AND "lastSentAt" >= '2026-11-02T10:26:27Z' AND "lastSentAt" < '2026-11-04T10:26:26Z';
```
(Column names checked against `prisma/schema.prisma`. Each `status` is cast to text because the four models use different enums.) If any rows come back, one fix is to rewrite those `articleKey`s to the URL before deploy. That is a data step for planning to decide; I have not built it.

## Agents run
None. I did the work myself: three one-line regex swaps plus tests.

## Deviations from the brief
- One pinned expectation changed (`whatsappPostText` G4, `x-1234` → `'x-1234'`), as explained above.
- Extra area files run: `social*` and `campaignChannels`, because they call `articleKey`.
- §1 tells you to run `npm run gen:vapid` for the dev keys. This session's standing rule forbids that command, so the two dev VAPID lines were generated with `node -e "require('web-push').generateVAPIDKeys()"` into the worktree `.env` only.

## Worth remembering
- The two regexes in `readsReport.ts` (`\d{5,}`) are a separate copy of the id rule. They were not covered by this brief's grep for `\d{4,}`.
- `articleContentOf` decides "is this an article" for every social channel (`isPublicArticleCampaign`, `isAllPushesCampaign`). A change to the id rule therefore also moves the article / site-page boundary for one-segment URLs.
- `postText.ts` now imports `reports.ts`, which loads the Prisma singleton. There is no cycle (reports.ts imports readsReport for types only). Tests and tsc are fine.

## Clean-up
```sh
git worktree remove ../taxscan-push-worktrees/article-id-six-digits
dropdb taxscan_push_build_article-id-six-digits; dropdb taxscan_push_build_article-id-six-digits_shadow
git branch -D build/article-id-six-digits
# (no remote branch exists: nothing was pushed)
```
