# Brief: send the Free digest to other Mailercloud lists

- **Date / name:** 2026-12-23-digest-other-lists  →  branch `build/digest-other-lists`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first)

## Goal
On Digests, after the day's digest is approved, a person ticks one or more allowed Mailercloud lists, sees the real number of
people, confirms, and the day's Free edition goes to them once. Paid readers and people who opted out of marketing never get it.

## Why (owner's words)
> 2026-12-23: "can we facilitate to send the newsletter to other mailing list available in mailercloud from this application?"
> "The sender can probably do multi select the list and send it?" → "go with your recommendations."

The team does this by hand today: the 22 Dec Free draft was re-aimed in Mailercloud at the lists CA + ICAI Directory.
Owner's decisions: **Free edition only** · **an ADMIN picks the allowed lists once, senders see only those** · **ADMIN and PUBLISHER
may send** · **paid and No-marketing people always left out** · **each list at most once per digest day**.

## Proven on the real account, 2026-12-23 (own test addresses only)
Two lists, three people: one on both lists, one tagged Premium, one tagged No marketing. A segment over both lists with two
"is not tagged" rules → `active_count` 1, campaign `queued_total` 1, Finished, sent 1, delivered 1. So **one segment built from the
ticked lists** gives the exclusion and the one-email-per-person rule. Facts the code must respect:
- `POST /v1/segments {name, match:"all", lists:[<list NAMES, not ids>], rules}` → 201 `{id, count_status:"pending"}`. Max 150 lists,
  name max 100 characters and unique in the account. There is **no delete** for segments; `PUT /v1/segments/{id}` (same body) forces a recount.
- Rule that worked: `{filter_type:"tag", operator:"is_not_tagged", filter_by:"any_of", value:["<tag id>"]}`, one rule per tag.
  Tag ids go in as e.g. `SwEuw`; GET shows them as numbers (`26436`), so never compare the two forms.
- `GET /v1/segments/{id}` → `active_count`, `count_status` (`pending`|`ready`), `lists` (names), `rules`. The count took from 10 s to
  over 30 s for two contacts. **`ready` with 0 was also seen right after creation, before the new contacts were indexed.**
- Targeting **by list id was refused** for lists whose stored count was 0. Do not target lists directly; always the segment.
- `exclude_tag_ids` (5 Nov) and `exclude_segments` (23 Dec) are accepted by `/v2/campaign/save` but do NOT exclude. Never rely on either.
- `POST /v1/lists/search {limit (>= 10), page, search_name, list_type:1}` → `{data:[{id,name,contact_count (string),list_status}], list_count}`.
  ~142 lists; `contact_count` can be stale and includes people who cannot be mailed.

## Scope
**In:**
1. **Allowed lists (ADMIN).** New table `DigestAllowedList` (`mcListId` unique per portal, `name`, `active`, `offReason`, added by/at). On
   Digests, an ADMIN-only card "Other lists": search all Mailercloud lists, add one, switch one off. Adding needs a tick on
   "People on this list signed up with us or bought from us". Lists the digest already uses are refused here with a plain reason:
   the ids in `DIGEST_FREE_LIST_IDS`, `DIGEST_PREMIUM_LIST_IDS`, `AUDIENCE_MC_LIST_ID` and `DIGEST_FREE_EXCLUDE_LIST_IDS`.
2. **Send to other lists (ADMIN + PUBLISHER, cookie session only; the bearer is refused, as on Send Free).** A button on today's run.
   Multi-select of the allowed, active lists, each with its contact count and "sent today at HH:MM" (then not selectable). Two steps:
   - **Check:** the server re-reads each list by id (a renamed list → use the new name; a missing one → refuse), creates or `PUT`s the
     segment, **reads it back and refuses unless `lists` equals exactly the asked names and all the rules are present** (right number, all
     `is_not_tagged`, `match: all`), then the screen polls until `count_status` is `ready` and the count is above 0. Still 0 or pending
     after 10 minutes → "Mailercloud is still counting. Try again."; nothing is sent.
   - **Confirm:** "Send today's Free digest to 39,370 people on CA and ICAI Directory?" with the **real segment count**, the subject, and "Paid readers
     and people who opted out are left out. A sent email can't be recalled." Then send.
3. **Segment naming.** One segment per distinct set of lists, reused: `TS Lists (auto) <short hash of sorted list ids>`. Never one per day (they
   cannot be deleted by API). Always `PUT` before use, so the count and the rules are fresh.
4. **Rules in every segment, always:** not tagged `AUDIENCE_MC_TAG_PREMIUM`, `AUDIENCE_MC_TAG_NO_MARKETING`, `AUDIENCE_MC_TAG_FORMER`,
   `AUDIENCE_MC_TAG_FREE`, and the new `AUDIENCE_MC_TAG_NEWSLETTER` (these three already get the digest through Send Free). Premium, No-marketing or Newsletter
   tag unset → the feature refuses (fail closed).
   Former or Free unset → that rule is left out.
5. **Ledger.** New table `DigestListSend` (run, portal, runDate, state, segment id, unique campaign name, campaign id, subject snapshot, counted,
   targeted, reached, unsubscribes, bounces, complaints, write-ahead markers as on `DigestSend`, last error redacted, pressed by/at) and
   `DigestListSendList` (send, portal, runDate, `mcListId`, name snapshot) with **a unique key on (portal, runDate, mcListId)**: that key is the
   once-a-day rule, so two tabs or two people cannot send the same list twice. A send that **provably** never left (FATAL before schedule)
   releases its rows; an unclear one keeps them.
6. **Sending.** The campaign uses the frozen Free `html`, `text`, `preheader` and current subject of that run; nothing is rendered again. Name
   `TS-DIGEST-LISTS-<runDate>-<set hash>`. Same discipline as the runner: look the name up before the first create, save the id at once, set the
   marker before `schedule`, on an unclear answer ask `status()` and never call twice blindly. Reuse `DigestSender`; extend it (list search, segment create/update/read)
   rather than writing a second client. The digest tick resumes an unfinished send and polls until it is final.
7. **Gates, all checked again at confirm:** flag on · `DIGEST_SEND_LIVE` · today's run BUILT and **APPROVED**, not held · Free html present ·
   not quiet hours · before `DIGEST_CUTOFF`. One shared refusal text for the route and the button.
8. **Results** on the run and in its history: lists, who, when, counted / sent, unsubscribes, bounces, complaints, read from the campaign's
   `report_summary` (`sent`, `hard_bounce`, `unsubscribe`, `spam_complaints_count`) at the verify polls and then once a day for 3 days. Unknown = "—", never 0.
9. **Complaint brake.** Complaints / delivered above `DIGEST_COMPLAINT_HOLD_PCT` on a list send → every list in it is switched off with the reason and the
   admins get one email. Only an ADMIN can switch it on again.
10. **Audit** (new actions): list allowed, list switched off/on, list send pressed. Ids, list names and counts only; never an address or headline.
11. **Newsletter tag (owner, 2026-12-23: "Yes, add the newsletter tag to the brief").** Contacts on the newsletter list (new setting `DIGEST_NEWSLETTER_LIST_ID`; unset → the
    feature refuses) get the tag `AUDIENCE_MC_TAG_NEWSLETTER`, so rule 4 leaves them out.
    - Read: `POST /v1/contact/search/{listId} {limit:100, page}` returns `list_ids` and `tags` (comma-joined NAMES; the key is absent with no tags) per contact. The whole
      list (15,071) read in 23 s with 5 requests in parallel. A failed page after retries, or a short read against `contact_count`, → incomplete.
    - Write only for contacts that are on an **allowed, active** list and lack the tag: about 3,000 at most today, usually far fewer. Use the audience contact client's `putTags`
      with the union of present tags and the new one. Tags only: never create a contact, never a status, never touch another tag. Paced at no more than 5 a second.
    - When: one pass a day in the digest tick, outside 07:10–09:30 IST and not while the audience writer runs; plus a top-up inside **Check** for the ticked lists. If the top-up has
      more than 200 to tag, Check answers "Getting newsletter subscribers ready, about N minutes", the job goes on in the background and the screen keeps polling.
    - Check may only continue to the segment `PUT` when the read was complete and a **re-read shows the tag on every contact just tagged**. Incomplete or refused writes → Check
      refuses with a plain reason; nothing is sent. A contact Mailercloud refuses to tag is counted, logged without the address, and blocks the send for the lists it is on.
    - Someone who later leaves the newsletter list keeps the tag (they are only left out of these sends). Do not remove tags in this version.
12. Admin guide: a short "Send to other lists" section, version bump.

**Overlap, what is and is not prevented.** `exclude_segments` was tested on 2026-12-23 and **does NOT exclude**: a campaign to a 2-person segment that excluded a
segment holding one of them was sent to both. Never pass it and never rely on it; tag rules inside the segment are the only exclusion that works. So:
- Former members and CMS free readers: left out by the tag rules above.
- Newsletter subscribers (`SwZafy`): left out by the newsletter tag (point 11). Measured overlap on 23 Dec: 3,083 of 15,071 are on another list; CA 29, ICAI Directory 27,
  Shopscanpurchasers 260, Academy 212, Social Login TXN 2,436.
- Nobody is ever removed from a Mailercloud list: the API cannot do it (it can only delete the whole contact), and the lists stay useful as records.
- Two list sends on the same day: people on both sets get it twice. When a list send already went out today, the confirm says so: "Another list send went out at HH:MM.
  Anyone on both gets the digest twice. Tick all lists together next time."

**Out (do not build):** the paid edition to other lists · free-form emails · scheduling for later or automatic daily list sends · creating, editing or
uploading Mailercloud lists · counting people per ticked list after exclusions · any change to Approve, Send Free or the Premium path.

## Acceptance tests
Each one must PASS in the REPORT.
1. Flag off: no button, no card, routes 404, the tick does nothing new, no Mailercloud call.
2. Ticking two lists creates one segment with both **names** and the five tag rules, and one campaign targeting only that segment id.
3. The read-back differs (a list missing, a rule missing, `match` not `all`) → refused, no campaign created. Premium, No-marketing or Newsletter tag, or the newsletter list id, unset → refused.
4. Count `pending`, or `ready` with 0 → confirm refused; it becomes possible when a later poll gives `ready` and above 0.
5. The same list twice in a day → refused, also with two concurrent confirms on overlapping sets (one winner, one campaign; run it repeatedly).
6. Each gate in point 7 refuses at confirm even if the check passed earlier: not approved, held, quiet hours, past cut-off, not live.
7. Crash after create, and a timeout on schedule: the tick finishes the same campaign; never a second campaign and never a second `schedule` without a DRAFT status.
8. PUBLISHER can send but gets 403 on the allowed-lists routes; bearer refused on send; a list not allowed or switched off is refused even if posted by hand.
9. No campaign body ever carries `exclude_segments`; a second list send the same day shows the "both get it twice" warning in its confirm.
10. Complaint rate above the limit switches the lists off and mails once; an unknown rate does neither.
11. Send Free, Approve and Premium behave exactly as before (existing digest suites unchanged and green).
12. Screens checked in a real browser at desktop and 390 px: the list picker, the counting state, the confirm, the results. Use the `ui-developer` role.

13. Newsletter tag: only untagged contacts on an allowed, active list are written; their other tags survive; a second pass writes nothing. An incomplete read, a refused write, or a
    re-read without the tag → Check refuses and no segment or campaign call is made. A subscriber who joined since the daily pass is tagged by the top-up before the count.
14. The contact client still has no delete and no status write (the existing source-scan test stays green).

## Files
- `prisma/schema.prisma` + one additive migration · `src/services/digest/listSends.ts`, `newsletterTag.ts` (new) · `src/services/audience/mcContacts.ts` (list read) · `src/services/digest/mailercloud.ts`, `sender.ts`, `mockSender.ts`
- `src/services/digest/scheduler.ts` (hook in the tick) · `src/routes/digest.ts` · `src/lib/env.ts` · `src/services/backup.ts` (both ledgers and the allowed lists join the export, after `DigestRun`)
- `admin/src/views/Digests.vue` + a new component · `admin/src/views/Activity.vue` · `admin/src/views/Guide.vue`
- Tests: `src/__tests__/digestListSends*.test.ts`

## Constraints
- Flag: `DIGEST_LIST_SENDS_ENABLED` default **off**.
- Migrations: additive only.
- Full suite: **yes** (schema + config + a send path).
- Never print the API key or an address. No real Mailercloud call from the build: use the fake (`digestMailercloudFake.ts`) and give it the segment behaviour above,
  including list reads with `tags` and `list_ids`, names-not-ids, the numeric tag ids on GET, and `ready` with 0 at first.

## Context the builder needs
- `pressSendFree`, `scheduleBlocker`, `lookupThenCreate`, `issueSchedule`, `verifyStep` in `runner.ts`; `holds.ts` for the shared refusal wording; `ConfirmPush.vue`.
- Unsubscribes from these campaigns already reach `EmailSuppression` through the webhook (keyed by address, not by campaign). Do not change it; add a test that a
  webhook event for a `TS-DIGEST-LISTS-…` campaign still writes the suppression.
- `Income Tax | book Purchased`-style names contain odd characters: names go to the API exactly as `/v1/lists/search` returned them.
- `src/services/digest/lookup.ts` (`digest:lookup`) should also find the day's list campaigns, for the after-restore check.

---

## Follow-up 1 (owner, 2026-12-23): help text for finding a list among 100+
> "Can we also help with text on how to filter from 100 of lists in the admin?"

The feature is live (PR #138, flag on). Branch `build/digest-other-lists-help`, base `origin/develop`. **Text only**: no change to the search, routes, schema or flags.

**In** (`admin/src/components/OtherListsCard.vue`, the "Add a list from Mailercloud" part):
1. Under the label, before the search box, always visible:
   "Mailercloud has more than 100 lists. Type part of the list's name and press Search. Capital letters don't matter. For example, *academy* finds every list with
   "academy" in its name. Leave the box empty to see the first 20 in A–Z order."
2. Below it: "Choose only lists where people signed up with us or bought from us. The number beside each list is everyone on it, including people who can't be mailed."
3. Placeholder: `Part of the name, e.g. academy`.
4. No match: "No Mailercloud list has "<query>" in its name. Try one word, or a shorter part of it."
5. More than 20 found: "Showing 20 of <n>. Type more of the name to narrow it."
6. Tie the help to the input with `aria-describedby`.
7. The same help in short in the admin guide's "Send to other lists" section, version bump.

**Acceptance:** the texts show as written at desktop and 390 px in a real browser; the empty, no-match and more-than-20 cases each checked; the example is true (a search for
"academy" is case-insensitive and matches anywhere in the name).
**Full suite:** no. Run tsc, lint, `build:admin`, `listSendView` and the guide tests.
