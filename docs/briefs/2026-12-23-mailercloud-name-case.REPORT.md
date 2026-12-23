# REPORT: mailercloud-name-case

- **Branch:** `build/mailercloud-name-case`, base `origin/develop` 70ede50. **Code commit:** 87a9d36.
- **Migrations / flags:** none. No real Mailercloud call.

## Files
- `services/digest/sender.ts`: the shared `campaignNameKey` helper.
- `services/digest/{mailercloud,lookup,webhook,mockSender}.ts`: campaign names compared by it.
- Tests: `digestMailercloudFake.ts` (title-cases on save, search ignores case), new `digestNameCase.test.ts`, one case in `digestWebhook.test.ts`, `ssoSignIn.test.ts`.

## Acceptance tests
| # | Result |
|---|---|
| 1 | PASS. Daily Free and Premium: `digestNameCase`. List send: `digestListSends` section 7, now running against the title-casing fake |
| 2 | PASS |
| 3 | PASS |
| 4 | PASS |
| 5 | Below |

## Failed with the new fake before the fix (12, in 3 files)
- `digestListSends`: "7. a lost reply …" › "FATAL before schedule releases the lists; pressing again reuses the row and our own draft"; "a crash after create … resumes the same campaign once the claim is stale"; "a foreign draft with our name is never scheduled"; "after a release, an old draft is not sent once the subject has changed"; "create applied, reply lost: the tick adopts the same draft …". And "after a restore, and the webhook" › "digest:lookup finds the day's list campaigns".
- `digestMailercloud`: "findCampaignByName" › "found → that id"; "two campaigns with the exact name → inconclusive"; "walks past a full first page"; and "duplicates carry their own code (7b)".
- `digestLookup`: "prints name, id, status and reach …"; "two campaigns with the exact name: both listed, flagged DUPLICATE …".

So lost-reply adoption and the foreign-draft guard did not work on the real account for list sends, which are live (PRs #138, #139), nor for the daily digest.

## Test results
- `npx tsc -p tsconfig.json --noEmit` clean; `npm run lint` exit 0.
- Full suite: `Test Suites: 1 failed, 152 passed, 153 total`, `Tests: 1 failed, 3908 passed, 3909 total`. The failure is the known-flaky `digestRetention` "EmailEvent fold"; run alone 3 times: `Tests: 6 passed, 6 total` each.

## Worth knowing
- The CMS `sub` in the SSO test is now 18 random digits (a sub must be digits).
- An event's dedupe key still uses the campaign name as received; unchanged on purpose.
- Done by the build session itself (no subagent).

## Clean-up (planning, after merge)
`git worktree remove ../taxscan-push-worktrees/mailercloud-name-case`; `dropdb taxscan_push_build_mailercloud_name_case` (and `_shadow`); `git branch -D build/mailercloud-name-case`; `git push origin --delete build/mailercloud-name-case`.
