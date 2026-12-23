# REPORT: digest-other-lists (brief 2026-12-23-digest-other-lists, including the newsletter tag)

- **Branch:** `build/digest-other-lists`, base `origin/develop` 1f3bc44. **Code commit:** 735b826.

## Before switching the flag on (planning)
Nothing was tried against the real Mailercloud account. Check these with a small send to own test addresses:
1. **Segment search.** The brief did not cover `POST /v1/segment/search`; the public docs say it needs `limit, page, search, sort_field, sort_order`. The first build sent only two and was fixed before commit. It is how a set's segment is reused: press Check twice for the same set.
2. **`GET /v1/segments/{id}`** is not in the public docs. The code follows the brief's observation (`lists`, `rules`, `match`, `count_status`, `active_count`).
3. **`list_ids` format** in `POST /v1/contact/search/{listId}`.
4. **Recount timing:** just after a `PUT`, a segment may briefly show the old count as `ready`.

Settings needed: `DIGEST_LIST_SENDS_ENABLED` (also `DIGEST_ENABLED`, `DIGEST_SEND_LIVE`), `DIGEST_NEWSLETTER_LIST_ID`, `AUDIENCE_MC_TAG_NEWSLETTER`, plus the Premium and No-marketing tags and the sync key.

## Migration and flags
- `20261223085728_digest_list_sends`: additive only (allowed lists, the two ledger tables, audit actions).
- New flag `DIGEST_LIST_SENDS_ENABLED` (default off); new settings `DIGEST_NEWSLETTER_LIST_ID`, `AUDIENCE_MC_TAG_NEWSLETTER` (in `.env.example`).

## Files
- New: `services/digest/{listSends,listSendRunner,newsletterTag}.ts`, `routes/digestListSends.ts`, `admin/src/components/{ListSendPanel,ListSendResults,OtherListsCard}.vue`, `admin/src/composables/listSendView.ts`, tests `digestListSends.test.ts`, `listSendView.test.ts`.
- Changed: schema, env, `.env.example`, `index.ts`, digest routes, `sender/mailercloud/mockSender/scheduler/screen/alerts/holds/lookup`, `audience/{mcContacts,writer}`, `backup.ts`, `restore-backup.ts`, `digest-lookup.ts`, `Digests.vue`, `Activity.vue`, admin guide (v2.55; footer said 2.51, corrected), `digestMailercloudFake.ts`.

## Acceptance tests
| # | Result |
|---|---|
| 1–10 | PASS (`digestListSends`; 5 runs 6 rounds) |
| 11 | PASS (existing digest suites unchanged, in the full suite) |
| 12 | PASS (browser, 1280 and 390 px). Not exercised there: greyed button with a reason, `refused` and `timed_out` states, refused confirm |
| 13, 14 | PASS |
| webhook suppression for a list campaign | PASS |

## Test results
- `npx tsc -p tsconfig.json --noEmit` clean; `npm run lint` exit 0; `npm run build:admin` `✓ built`.
- Full suite: `Test Suites: 152 passed, 152 total`, `Tests: 3904 passed, 3904 total` (run again after the last fix; `digestListSends` alone 42 passed).
- The run before that had 2 failures, on a loaded machine and a build database still holding the browser check's seed rows: `digestMailercloudRunner` (seeded `mc1`/`mc2` campaign ids clash with the fake's unique ids; passes on an empty database) and `whatsappListsSpeed` (timing; passed alone).

## Deviations and additions
- Refusals are 409, not 502: the screen reads 502 as "outcome unknown" and Cloudflare replaces its body.
- Also refused as an allowed list: the newsletter list itself.
- A ready Check expires after 30 minutes. Checks live in memory: a restart means pressing Check again.
- The audience writer and newsletter tagging exclude each other (both write a contact's full tag set).
- Tagging refuses if no contact read from the newsletter list reports that list in `list_ids`.
- The `DIGEST_AUDIENCE_FROM_CMS` send guard is not consulted by list sends (not asked for).
- `docs/BACKUPS.md` not updated (not listed).

## Worth knowing
- Fixed in review: after a release, pressing the same set adopted our earlier draft even if the subject had changed since, so the old wording would have gone out. It now refuses and asks for that draft to be deleted in Mailercloud. Only the subject is compared; the Free html is frozen at build.
- After a restore, keep the flag off for that day: a same-set campaign is adopted by name, an overlapping set is not caught.
- Server texts show 24-hour time ("14:46"), the screen "02:46 pm".
- BUILD-SESSION suggestion: browser seeding should use a separate database, or reset it before the full suite.

## Agents
`backend-developer`, then `ui-developer`; `web-fetch` for Mailercloud's public segment docs.

## Clean-up (planning, after merge)
```sh
git worktree remove ../taxscan-push-worktrees/digest-other-lists
dropdb taxscan_push_build_digest_other_lists; dropdb taxscan_push_build_digest_other_lists_shadow
git branch -D build/digest-other-lists; git push origin --delete build/digest-other-lists
```

## Follow-up 1: help text for finding a list
- **Branch:** `build/digest-other-lists-help`, base `origin/develop` 03b2fb6. **Code commit:** 20832dd.
- **Files:** `OtherListsCard.vue`, admin guide (v2.56). No routes, search, schema or flags.
- **Items 1–7:** done as written. Acceptance **PASS**: real browser at 1280 and 390 px (fake Mailercloud); empty box (20 of 34 shown), no match, and `ACADEMY` / mid-name searches checked.
- **Tests:** tsc clean, lint exit 0, `build:admin` built; `listSendView` + the test files that mention the guide: `Test Suites: 7 passed, 7 total`, `Tests: 158 passed, 158 total`. No full suite (brief).
- **Additions:** on a phone the Search button now sits under the box, because the placeholder was cut to "e.g. academ". With an empty box and no lists at all the message is "Mailercloud has no lists."
- **Note:** done by the build session itself (no subagent). The browser check ran the earlier harness with `npx tsx`, which npm downloaded into its cache.
- **Clean-up:** `git worktree remove ../taxscan-push-worktrees/digest-other-lists-help`; `dropdb taxscan_push_build_digest_other_lists_help` (and `_shadow`); `git branch -D build/digest-other-lists-help`; `git push origin --delete build/digest-other-lists-help`.
