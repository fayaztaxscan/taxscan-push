# Brief: a taxscan article id is 6+ digits (years at the end of a slug are not ids)

- **Date / name:** 2026-12-03-article-id-six-digits  →  branch `build/article-id-six-digits`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first)

## Goal
The three places that read a trailing number from a taxscan.in URL as the old CMS's article id accept only **6 or more
digits**, so a new-CMS slug ending in a year or section number (`…-act-1961`, `…-2024`) is no longer taken for an id.
Two different articles can then never merge into one key.

## Why
> Build REPORT 2026-12-03-whatsapp-premium-group item 1: `articleKey()` merges any two slugs ending in the same 4+ digit
> run. Owner, 3 Dec: "go with recommendation" (fix: 6+ digits).
> Prod check 3 Dec: real old ids in `Campaign.url` run from 202,526 to 1,452,282 (all ≥ 6 digits). Ten URLs ever ended in
> a 4–5 digit run, all slugs (years etc.); none has collided yet.

## Scope
**In:**
- `src/services/reports.ts` ≈ 346 `ARTICLE_ID`, `src/services/reads.ts` ≈ 46 `TRAILING_ID`,
  `src/services/whatsapp/postText.ts` ≈ 9 `TRAILING_ID`: `/-(\d{4,})$/` → `/-(\d{6,})$/`. Better: ONE exported
  constant (e.g. in `reports.ts` beside `articleKey`) that all three import, with a comment citing the id range above.
- A 4–5 digit tail now falls through to the existing fallback in each place: the full URL in `articleKey`, the path in
  reads, and the slug for `utm_content`.
- Tests: `…-act-1961` and `…-gst-2024` slugs are keyed by URL (two such articles = two keys); `…-1452282` and
  `…-202526` still key as `article:<id>`; `utm_content` for `…-2024` = the slug.

**Out (do not build):**
- No data migration. Stored rows keep their keys. Unique keys already written (WhatsAppPost / WhatsAppGroupPost /
  LinkedIn / Facebook `articleKey`) for the 10 affected URLs stay as they are; say in the REPORT whether any live
  uniqueness could now let one old article post twice. If it can, describe it, don't fix it.
- No other change to `articleKey`, the 90-day re-capture rule, or reads joins.

## Acceptance tests
1. The constant is defined once and imported by the three files (or the REPORT says why not).
2. The cases above pass. Existing reports / reads / WhatsApp / social tests pass unchanged, or the REPORT lists each
   expectation that pinned a 4–5 digit id and why it changed.
3. A grep in the REPORT shows no other `\d{4,}` id regex left in `src/`.

## Files
- `src/services/reports.ts`, `src/services/reads.ts`, `src/services/whatsapp/postText.ts`.
- Tests: the existing test files of those three areas (+ new cases).

## Constraints
- Flag: none (bug fix; a computed key only).
- Migrations: none.
- Full suite: no. Area tests: `reports*`, `reads*`, `readsReport*`, `whatsapp*`, `linkedin*`, `facebook*`,
  `telegram*`, `digest*` (they all key by `articleKey`).
- Docs: none.
