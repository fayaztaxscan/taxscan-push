# Brief: find our Mailercloud campaigns whatever capitals Mailercloud gives them

- **Date / name:** 2026-12-23-mailercloud-name-case  →  branch `build/mailercloud-name-case`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first)

## Goal
The "does a campaign with this name already exist?" lookup finds our campaigns again, so a lost reply or a database restore cannot lead to a second campaign.

## Why (found by planning, 2026-12-23, on the real account)
Mailercloud title-cases a campaign's name when it is saved, and returns it that way from `/v1/campaign/list` and `/v1/campaign/{id}`:

| We send | Mailercloud returns |
|---|---|
| `TS-DIGEST-2026-12-23-PREMIUM` | `Ts-Digest-2026-12-23-Premium` |
| `TS-DIGEST-LISTS-2026-12-23-6528ba9a0e` | `Ts-Digest-Lists-2026-12-23-6528Ba9a0e` |

The list `search` itself ignores case (all three searches returned the right rows). Our comparison does not (`c.name === name` in `scanByName`), so the lookup before every first create
always answers "none exists". The fake keeps the case, so no test noticed. Segment names are **not** changed by Mailercloud.

## Scope
**In:**
1. `src/services/digest/mailercloud.ts`: campaign names compared without regard to case, in `findCampaignByName`, `findCampaignsByName` and `findCampaignsByPrefix`. One small shared helper.
   Two campaigns whose names differ only in case count as duplicates (the existing `duplicate_name` refusal).
2. `src/services/digest/webhook.ts`: linking an event to a send by name, and the `TS-DIGEST-` prefix checks, also ignore case. Linking by campaign id stays first.
3. `src/services/digest/lookup.ts` / `npm run digest:lookup`: finds and prints the day's campaigns, list sends included.
4. `digestMailercloudFake.ts`: title-case campaign names on save as observed: in each part between hyphens or spaces, the first letter becomes a capital and every other letter small
   (`6528ba9a0e` → `6528Ba9a0e`). Both table rows as tests. The fake's search ignores case.
5. `src/__tests__/ssoSignIn.test.ts` line ~657: the check that "7001" is not in the users list fails when those digits occur by chance in a generated e-mail or id (CI 51301927758). Use a CMS sub that cannot occur by chance.

**Out:** renaming campaigns; changing the names we send; any other send logic.

## Acceptance tests
1. With the fake title-casing: a lost create reply → the next tick adopts the same campaign, for the daily digest (Free and Premium) and for a list send. One campaign each.
2. A campaign already sent under the title-cased name (restore case) is adopted and never re-sent.
3. Two campaigns differing only in case → `duplicate_name`.
4. A webhook event that carries only the title-cased name is linked to its send.
5. All tests that failed before the fix with the new fake are named in the REPORT (shows the fake now catches it).

## Constraints
- Flag: no flag — a correction to a safety check. Migrations: none.
- Full suite: **yes** (send path).
- No real Mailercloud call.
