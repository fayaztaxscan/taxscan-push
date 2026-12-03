# Automatic daily email digest: design (phase 1)

Status (23 Oct 2026): **tasks 1–14 built on `develop`** (the "Built" notes in §13), **not enabled**. Task 13 wired the
1-minute scheduler tick (`scheduler.ts`) and `health.ts`, so the digest now runs by itself once `DIGEST_ENABLED` is on.
Every behaviour sits behind flags that default OFF. Rollout: `docs/DIGEST_PILOT_RUNBOOK.md`.
Written 2026-10-22 for owner review.

Owner rulings this design is bound by (all 2026-10-22):

- At most **one digest per audience per day**. A digest is **never re-sent** and **never sent late on a
  later day**.
- Content is **frozen at the morning build**. It covers stories since the previous digest's build. A
  late retry the same day sends the same frozen version.
- Retries run at **+1, +5 and +15 min after the first failure, then every hour until 17:00 IST**. After
  17:00 the day is **skipped**, and its 2–3 top stories roll into tomorrow's digest (excluding anything
  already sent).
- **Non-retryable errors** alert admins at once and are not retried: quota or funds (Email API 9002), a
  bad key (401), a validation error (400). If someone fixes the cause before 17:00, the health check or
  "Retry now" sends that day's digest.
- **Partial send:** recipients who were reached are done. Recipients who were not reached get the
  roll-forward stories in tomorrow's digest.
- Alerts go through a **different channel** from the one that failed (ElasticEmail, which already sends
  our report emails), plus a banner in the admin.
- **No ad slot is ever empty.** Premium readers never see the subscription ad. They get a substitute ad
  in that slot.
- Templates go **Draft → Active → Archived**, with **one ACTIVE template per audience**. Every template is
  responsive at all sizes.
- **Expired members get the free digest** once a grace period has passed. This comes in a later phase:
  phase 1 has no CMS feed.

---

## 1. Goal, scope, non-goals

**Goal.** Each morning, build one digest of taxscan.in's best new stories, ranked the way the push
pipeline already ranks them. Send it to two audiences through the Mailercloud API without anyone having
to assemble it by hand. Fix the known defects of today's hand-made digest along the way:

Every defect found in two of today's digest copies (22 Oct 2026, sent identically to both audiences) has a
fix here. Each fix is either enforced by code (the template validator or the renderer refuses to proceed)
or is a gate in the rollout (§10), so none of them can quietly come back.

| # | Defect in today's digest | Fix in this design | Enforced by |
|---|---|---|---|
| 1 | No RFC 8058 one-click unsubscribe (List-Unsubscribe is `mailto:` only) | Campaign sends carry Mailercloud's own unsubscribe headers, which we cannot set through the campaign API. **Rollout gate:** a live send to staff must show `List-Unsubscribe` with an https URL **and** `List-Unsubscribe-Post: List-Unsubscribe=One-Click` before stage 3 (§10). If it is missing, stage 3 stops and the owner decides (account setting, or sending through the Email API, which lets us set both headers) | Rollout gate |
| 2 | HTML ~98 KB, close to Gmail's ~102 KB clip | Size budget: warn at 80 KB, **refuse at 90 KB** of HTML, checked when a template is saved and on every build | Validator + renderer |
| 3 | Stale visible date ("Oct 15 2026" on a 22 Oct mail; inconsistent case) | Date is generated from `runDate` in IST, one fixed format ("22 October 2026") | Renderer |
| 4 | Subject is not the lead story | Subject = the lead story's headline (≤ 90 chars) | Renderer |
| 5 | All-or-nothing unsubscribe ("opt out of all type of emails") | Campaigns are created with Mailercloud's `mailing_preference` on, so the footer offers **manage preferences** as well as unsubscribe; footer wording no longer says "all types". Service mail to paid members (later phase) uses the Email API stream, so a digest unsubscribe never blocks it | Template footer block + campaign payload |
| 6 | No postal address | A footer block the template cannot remove | Validator |
| 7 | Empty preheader (inbox shows "Oct 15 2026 View this email in your browser") | Preheader generated: "Plus N more: <2nd headline>…", sent as `email_preheader` and as hidden preview text | Renderer + validator |
| 8 | 26 images, all `alt=""` | Every image needs alt text; article thumbnails get the headline as alt | Validator + renderer |
| 9 | `noreply@` From and Reply-To | **Monitored reply address** on the verified sending subdomain (owner-approved) | Config (refuses a `noreply` address) |
| 10 | 15 items per mail (rulings + ICAI + explainers + job ads) | **Cap 12**, minimum 5; phase 1 takes only queue-approved items, so unreviewed explainers and job posts stay out (owner-approved) | Builder |
| 11 | No visible premium benefit; both groups get the same copy | Separate **Premium** variant: its own active template (premium header label), no subscription ad, its own ad pool | Builder + ad picker |
| 12 | Paid members shown "Subscribe now — ₹2,599/year" | Ad picker filters by audience, plus a hard guard that refuses a subscription ad in a Premium send; the slot is filled from the pool, never left empty | Ad picker (fails closed) |
| 13 | Ad text and "Buy now" exist only inside images | Every ad has a live-text headline + a real CTA button + alt text | Ads screen validation |
| 14 | Ad images heavy (1080×1080, ~200–225 KB each, shown at 300 px), plus a desktop/mobile copy swap | **One scalable creative per ad** (≤ 1200 px wide, ≤ 150 KB); no `display:none` swaps. **Total image weight budget per email: 600 KB**, with a warning on build | Ads validation + renderer |
| 15 | "46% off" with no end date; the same ads every day | Every ad has start/end dates (expired offers drop out on their own) and rotates by priority within its slot | Ad picker |
| 16 | No conversion attribution (Mailercloud conversions = 0) | UTM on every article and ad link; each ad placement recorded per send for later order matching | Renderer |
| 17 | Generic header banner from April; copy-of-copy campaign names ("Copy (85) … (Copy)") | Header comes from the active template; campaign names are generated ("Taxscan Digest · 22 Oct 2026 · Free") | Template + runner |
| 18 | Not designed for every screen or for dark mode | Fluid single column, works without media queries, Outlook fallback, ≥ 16 px body, ≥ 44 px taps; **dark-mode check** in the template preview (logos and colours readable on dark backgrounds) | Template validator + preview |

**In scope (phase 1):**

- Pick the stories, rank them and freeze them.
- Render two variants: **Free** and **Premium**.
- Create, schedule and verify one Mailercloud campaign per variant.
- Run the retry and roll-forward state machine.
- Receive webhooks: unsubscribe, hard bounce and spam reports feed our suppression copy and reporting.
- Alerts and an admin banner.
- Three admin screens: **Digests**, **Templates** and **Ads**.

**Non-goals (phase 1). Each one leaves a seam:**

- **Welcome and marketing mail** (later phase). Per the CMS team (22 Oct 2026), **receipts, renewal
  reminders, expiry notices and invoices stay with the CMS**; this platform never sends them. It sends only
  the welcome email, the digest and marketing. The seam: the `DigestSender` interface gains a
  `sendTransactional()` method, and `EmailSuppression` already exists for those sends to check.
- **CMS → contact-tag sync** (premium / free / expired, plus nightly reconciliation). The seam: audiences
  are referenced by Mailercloud list, segment or tag IDs held in config. When tags start being maintained
  automatically, the digest code does not change.
- **Per-reader frequency or overlap across push and email.** The seam: `EmailSuppression` and
  `EmailEvent` key readers by a normalised address or its hash.
- **Conversions to Academy or Shop orders.** The seam: every link carries UTM parameters, and every ad
  placement is recorded per send.
- Manual or promotional campaigns. These stay in Mailercloud's own UI.

---

## 2. Architecture and data flow

```
                      ┌────────────── existing push pipeline (unchanged) ──────────────┐
 taxscan.in RSS ──►   │ poller.ts → classify.ts → Campaign rows (sendQueue, authority,  │
 + sitemap reconciler │ categories, createdAt = capture time)                           │
                      └──────────────────────────────┬─────────────────────────────────┘
                                                     │ read-only SELECT, once a day
                                                     ▼
 node-cron (1/min, IST) ─► digest/runner.ts  advanceRun()   ◄── the ONE door (see §2.1)
        │                    │
        │   T−60 min         ├─► builder.ts   select + rank + dedupe + roll-forward
        │                    │                 → DigestRun + DigestItem rows (FROZEN)
        │                    ├─► ads.ts       fill every slot per audience → DigestAdPlacement
        │                    ├─► renderer.ts  active template × items × ads → html + text
        │                    │                 (size budget, UTM, footer) → DigestSend.html (frozen)
        │                    ├─► health.ts    Mailercloud client-details ──┐ on failure:
        │                    ├─► sender.createDraft()  (is_publish "0")     │ alerts.ts → ElasticEmail
        │                    │      → DigestSend.mcCampaignId persisted     │ + /api/digest/status banner
        │   T (07:30?)       ├─► gates: flag · quiet hours · approval · cutoff · one-per-day
        │                    ├─► sender.schedule(mcCampaignId, now)  ── same id on every retry
        │   T+10m … 17:00    └─► sender.status(id) / campaign_sent webhook → SENT | PARTIALLY_SENT
        │
 Mailercloud ──webhook──► POST /api/webhooks/mailercloud/:token ─► webhook.ts
   (unsubscribe, hard_bounce, spam, campaign_sent, campaign_error)   → EmailEvent (no address)
                                                                      → EmailSuppression
 Admin SPA: Digests · Templates · Ads ──► /api/digest/* (cookie or bearer, role-gated)
```

Our own components do all the selection, ranking, rendering and bookkeeping. Mailercloud does the
actual sending, list hygiene and its own unsubscribe handling. Because the request path never calls
Mailercloud for ordinary screens, a Mailercloud outage leaves those screens working. (The exceptions are
"test send" and the actions that are explicitly retries.)

### 2.1 The doors: every way a digest can leave

There is one canonical function: **`src/services/digest/runner.ts → advanceRun(runId, trigger)`**. It
takes a run one step forward (build → create → schedule → verify) and enforces every gate *inside*
itself:

- the flag
- quiet hours, checked against the send instant
- the 17:00 cut-off
- approval
- max one per audience per day
- frozen content: the stored html is what gets sent and is never re-rendered
- fail-closed audience config

No other code calls `sender.schedule()`.

| Door | `file → function` | Behaviour |
|---|---|---|
| Morning cron + retry tick | `digest/scheduler.ts → tick()` | Calls `advanceRun(today, 'cron')` when `nextAttemptAt <= now`. |
| Admin "Retry now" | `routes/digest.ts → POST /runs/:id/retry` | `advanceRun(id, 'retry')`. Skips the wait (`nextAttemptAt`) and nothing else. |
| Admin "Send now" (ConfirmPush) | `routes/digest.ts → POST /runs/:id/send-now` | `advanceRun(id, 'send_now')`. Moves the send instant earlier. Refused once a variant is SCHEDULED, SENT or SKIPPED. |
| Health-check recovery | `digest/health.ts → onRecovered()` | After a FATAL failure, a passing check calls `advanceRun(today, 'health')`, before 17:00 only. |
| Bearer `ADMIN_TOKEN` curl | the same routes | The same function and the same gates. |
| Test send (Digests or Templates) | `digest/testSend.ts → sendTest()` | **Exempt by design.** It creates a separate `TEST-…` draft and calls only `sender.testSend()`. It has no reference to `schedule()`. Recipients must be active app users or be listed in `DIGEST_TEST_RECIPIENTS`. |
| Mailercloud's own UI | (outside our code) | Someone could duplicate or send our campaign by hand there. We cannot gate that. Our campaign names carry a `TS-DIGEST-` prefix, and the Guide says not to touch them. |

---

## 3. Data model (Prisma)

Migration: **`2026MMDDhhmmss_email_digest`**. It contains only new tables, plus new values on the
`AuditAction` enum (`ALTER TYPE … ADD VALUE`, which takes a momentary lock). No existing table is
altered or backfilled, and `Event`/`Campaign` are untouched. The digest never writes to push's `Event`,
so `campaignStats()` and the push retention rule are not affected.

```prisma
enum DigestAudience   { FREE PREMIUM }
enum DigestBuild      { BUILDING BUILT BUILD_FAILED SKIPPED }
enum DigestApproval   { NOT_REQUIRED PENDING APPROVED HELD }
enum DigestSendState  { PENDING CREATED SCHEDULED SENT PARTIALLY_SENT FAILED SKIPPED }
enum SenderErrorKind  { RETRYABLE FATAL AMBIGUOUS }

/// One per IST calendar day. The unique (portal, runDate) IS the "max one per day" rule.
model DigestRun {
  id               String         @id @default(cuid())
  portal           String         @default("taxscan")
  runDate          DateTime       @db.Date          // IST date
  windowStart      DateTime                         // = previous run's builtAt (cap 72 h)
  builtAt          DateTime?                        // freeze instant = next run's windowStart
  build            DigestBuild    @default(BUILDING)
  skipReason       String?        // too_little_news|cutoff_passed|not_approved|held_by_editor|
                                  // build_failed|config_invalid|sanity_hold_expired
  approval         DigestApproval @default(NOT_REQUIRED)
  approvedByUserId String?
  approvedAt       DateTime?
  candidateCount   Int            @default(0)       // for the re-platform sanity guard
  healthOk         Boolean?
  healthCheckedAt  DateTime?
  healthError      String?
  alerts           Json           @default("{}")    // {kind: sentAt}, so one alert per kind per run
  createdAt        DateTime       @default(now())
  sends            DigestSend[]
  items            DigestItem[]
  @@unique([portal, runDate])
}

/// One per (run, audience): each variant is its own Mailercloud campaign with its own state.
model DigestSend {
  id               String          @id @default(cuid())
  runId            String
  audience         DigestAudience
  state            DigestSendState @default(PENDING)
  templateId       String?
  subject          String
  preheader        String
  html             String?         // FROZEN at build; nulled after DIGEST_HTML_RETENTION_DAYS
  text             String?
  htmlBytes        Int
  mcCampaignName   String          @unique   // TS-DIGEST-2026-10-23-FREE (since 23 Oct 2026; was …-FREE-<runId>)
  mcCampaignId     String?         @unique   // persisted the instant create returns
  sendAfter        DateTime                  // planned send instant (Send now moves it earlier)
  scheduledAt      DateTime?                 // when we called schedule
  sentConfirmedAt  DateTime?
  sentVia          String?                   // status_poll | webhook
  stepClaimedAt    DateTime?                 // DB claim; protects against two containers mid-deploy
  attempts         Int             @default(0)
  firstFailureAt   DateTime?
  nextAttemptAt    DateTime?
  lastError        String?                   // truncated, email-shaped substrings redacted
  lastErrorKind    SenderErrorKind?
  targeted         Int?                      // from the Mailercloud report
  reached          Int?
  opens            Int?                      // aggregate from the report API, trend only
  clicks           Int?
  rolledUnsub      Int             @default(0)   // EmailEvent rows folded by the sweeper
  rolledBounce     Int             @default(0)
  rolledSpam       Int             @default(0)
  run              DigestRun       @relation(fields: [runId], references: [id], onDelete: Cascade)
  placements       DigestAdPlacement[]
  @@unique([runId, audience])
  @@index([state, nextAttemptAt])
}

/// The frozen story list. Keyed by articleKey (taxscan's trailing id), NOT by GUID or Campaign id,
/// so a re-GUID'd or re-captured article still dedupes against earlier digests.
model DigestItem {
  id         String          @id @default(cuid())
  runId      String
  rank       Int
  section    String          // MAIN | ICYMI
  audience   DigestAudience? // null = both; ICYMI from a one-variant failure carries that audience
  articleKey String
  campaignId String?         // provenance; SetNull if the Campaign row goes
  title      String
  url        String
  authority  String?
  category   String          // reportCategory(), the coverage report's own rule
  excerpt    String?
  capturedAt DateTime
  run        DigestRun       @relation(fields: [runId], references: [id], onDelete: Cascade)
  @@unique([runId, articleKey, audience])
  @@index([articleKey])
}

model DigestTemplate {
  id               String         @id @default(cuid())
  name             String
  audience         DigestAudience
  status           String         // DRAFT | ACTIVE | SCHEDULED | ARCHIVED
  source           String         // MJML (if approved) or HTML, with our {{placeholders}}
  compiledHtml     String         // compiled at SAVE time; the send path never compiles
  layout           Json           // {maxItems, adSlots:[afterItem…], sections:[…]}
  subjectPattern   String         @default("{{lead.title}}")
  preheaderPattern String
  startsAt         DateTime?      // SCHEDULED overrides only, e.g. Budget week
  endsAt           DateTime?
  replacesId       String?        // the template it displaced, which one-click revert restores
  validation       Json           // last check: alt, unsubscribe, address, preheader, bytes
  createdByUserId  String?
  createdAt        DateTime       @default(now())
  updatedAt        DateTime       @updatedAt
  @@index([audience, status])
}
// Raw SQL in the migration: CREATE UNIQUE INDEX one_active_template_per_audience
//   ON "DigestTemplate"(audience) WHERE status = 'ACTIVE';   (the DB enforces "one ACTIVE")

model DigestAd {
  id              String    @id @default(cuid())
  name            String
  kind            String    // HOUSE | SUBSCRIPTION | RENEWAL; SUBSCRIPTION is never eligible for PREMIUM
  headline        String
  altText         String
  body            String?
  ctaText         String
  linkUrl         String    // must pass isAllowedPushUrl(); UTM is added at render, never stored
  imageId         String?
  audience        String    // ALL | FREE_ONLY | PREMIUM_ONLY ("exclude premium" = FREE_ONLY)
  topic           String?   // matched against the lead items' report category
  slots           Int[]     // empty = any slot
  priority        Int       @default(0)
  isSlotDefault   Boolean   @default(false)   // fallback for its slots
  startsAt        DateTime?
  endsAt          DateTime?
  status          String    // ACTIVE | PAUSED | ARCHIVED
  createdByUserId String?
  updatedAt       DateTime  @updatedAt
  @@index([status])
}

model DigestAdImage {               // a single scalable creative, 1200 px wide (shown at ≤600)
  id        String   @id           // sha256 of the bytes; served at /email-assets/<id>.<ext>
  mime      String
  width     Int
  height    Int
  bytes     Bytes                  // ≤ 150 KB, validated, not resized
  createdAt DateTime @default(now())
}

model DigestAdPlacement {           // reader: ad rotation (least recently used) + per-ad report
  id         String     @id @default(cuid())
  sendId     String
  adId       String
  slot       Int
  utmContent String
  createdAt  DateTime   @default(now())
  send       DigestSend @relation(fields: [sendId], references: [id], onDelete: Cascade)
  @@index([adId, createdAt])
}

/// Webhook events. NO email address stored here, only a hash for dedupe.
model EmailEvent {
  id           String   @id @default(cuid())
  provider     String   @default("mailercloud")
  type         String   // UNSUBSCRIBE | HARD_BOUNCE | SPAM | CAMPAIGN_SENT | CAMPAIGN_ERROR
  mcCampaignId String?
  sendId       String?
  emailHash    String?  // sha256(normalised address)
  dedupeKey    String   @unique   // provider retries must not double-count
  meta         Json?
  receivedAt   DateTime @default(now())
  @@index([sendId])
  @@index([receivedAt])
}

/// Our copy of who must not be mailed. Mailercloud enforces its own list for campaigns; this copy is
/// what future lifecycle sends check, and what restores opt-outs after a disaster.
model EmailSuppression {
  id          String   @id @default(cuid())
  email       String   @unique    // normalised lowercase; NEVER logged
  reason      String              // UNSUBSCRIBE | HARD_BOUNCE | SPAM | MANUAL (escalates, never down)
  source      String              // mailercloud_webhook | manual
  firstSeenAt DateTime @default(now())
  lastSeenAt  DateTime @default(now())
}
```

**One definition for the displayed run state.** The owner's vocabulary for a run is building, created,
scheduled, sent, partially_sent, failed and skipped. That state is *derived* by a single function,
`digestRunState(run, sends)`, from `DigestRun.build` and the `DigestSend.state` values. It is never
stored in a second place.

**Readers and lifecycle.** Every new table names who reads it and when its data goes.

| Table | Reader | Lifecycle |
|---|---|---|
| DigestRun / DigestSend | Digests history and banner | Kept (~365 + 730 rows/yr); `html`/`text` nulled after 30 days |
| DigestItem | Dedupe (90 days), roll-forward, history | Kept (~5k rows/yr) |
| DigestTemplate / Ad / AdImage | Builder, admin screens | Archived, never deleted |
| DigestAdPlacement | Rotation, per-ad report | Kept (~2k rows/yr) |
| EmailEvent | Per-send unsubscribe/bounce/spam counts, complaint-rate alert, webhook liveness | **90 days, then folded into `DigestSend.rolled*` and deleted.** Rolled + live: `digestSendStats()` is the single implementation. |
| EmailSuppression | Future lifecycle sends, suppression count on the Digests screen | **Never deleted automatically** (an opt-out persists), except the owner's re-subscribe rule below |

**Re-subscribe (owner decision, 23 Oct 2026: "if someone re-subscribes, put them back on the list
automatically").** Mailercloud's webhook has no subscribe event, so the trigger is the CMS Feed 1 consent
event: `marketing_consent = true` with a timestamp **newer than the suppression's `lastSeenAt`**.
- **UNSUBSCRIBE:** a newer explicit opt-in lifts it automatically. The `EmailSuppression` row is **deleted**
  (the table means "must not be mailed"; a "lifted" flag would make every future reader of it remember to
  filter). The trace stays without the address: an `EmailEvent` row of type `RESUBSCRIBE` with
  `emailHash`, `meta {source: 'cms_feed1', consentAt, liftedReason: 'UNSUBSCRIBE'}`, plus an audit row
  holding the hash only. A later unsubscribe simply creates the row again.
- **HARD_BOUNCE and SPAM (owner decision, 23 Oct 2026): lifted only by an explicit opt-in dated AFTER the
  bounce or complaint** (`consentAt > lastSeenAt`, with `marketing_consent = true` arriving as an opt-in
  *event* in Feed 1), never by stale consent state such as a standing `marketing_consent = true` flag
  re-sent in a snapshot. Same deletion and trace as above, with `liftedReason` naming the reason.
- **MANUAL is never lifted automatically.** Only a person removes it.
- An opt-in older than or equal to `lastSeenAt` changes nothing (the opt-out is newer).
- **The recorded reason escalates (owner decision, 23 Oct 2026).** Rank **SPAM > HARD_BOUNCE >
  UNSUBSCRIBE**: a higher-ranked new event upgrades `reason`, a lower one never downgrades it, so an
  unsubscribe followed by a hard bounce is recorded as HARD_BOUNCE and a later opt-in is judged by the
  bounce rule. **MANUAL ranks above all three and is never rewritten by a webhook** (rewriting it to
  HARD_BOUNCE would make a person's decision liftable by an opt-in). `SUPPRESSION_RANK` in `webhook.ts` is
  the single definition; the SQL rank is generated from it.
- Implementation of the lift lands with the Feed 1 task. Nothing in task 8 lifts a suppression.

**Backup.** Add `DigestTemplate`, `DigestAd`, `DigestAdImage` and `EmailSuppression` to `backup.ts`.
Opt-outs and creative work cannot be re-derived after a restore. *(Built in task 11, which also added the run
ledger — `DigestRun`, `DigestSend`, `DigestItem`, `DigestAdPlacement` — and `EmailEvent`; see the task 11 note.)*

**Query cost.** The builder reads `Campaign` by `portal` + `createdAt` range once a day. There is no
`createdAt` index today. Before deciding whether to add `@@index([portal, createdAt])`, run
`EXPLAIN (ANALYZE, BUFFERS)` on prod (read-only). A once-a-day sequential scan may well be fine.

---

## 4. Services and modules (`src/services/digest/`)

| Module | Responsibility |
|---|---|
| `sender.ts` | The **`DigestSender` interface** and the Mailercloud implementation (`mailercloud.ts`). Methods: `health()`, `createDraft(input) → {campaignId}` (always `is_publish: "0"`, so it cannot send), `schedule(id, 'now')`, `status(id) → {state, targeted, reached}`, `report(id) → {opens, clicks}`, `testSend(id, emails)`. Every failure is a typed `SenderError {kind, code, http}`: 429/5xx/timeout → RETRYABLE; 401, 400, 9002 → FATAL; a timeout *after* the request was sent on create/schedule → AMBIGUOUS. Auth goes in the `Authorization: <key>` header, **with no `Bearer ` prefix**. Backoff inside one call (task 2 as built): only for calls safe to repeat (health, status, report, the name lookup) — exponential with jitter on 429/5xx/network failure, ~1 s doubling, step capped at 30 s, at most 5 retries; createDraft, schedule and testSend are never repeated inside the client. 30 s timeout per request. There is no Retry-After header to honour. Uses zero-dependency `fetch`. Tests inject `FakeSender`. |
| `builder.ts` | Picks candidates and freezes them (§4.1). |
| `ads.ts` | `pickAds(slots, audience, items, at)`. For each slot, the eligible ads are those that are ACTIVE, inside their date window, match the audience, allow the slot and are not already used in this email. They are ordered: topic match, then priority, then least recently placed. If none is eligible, the slot's default ad is used; if there is no default either, the build **fails closed** with `config_invalid` and an alert. **A second guard:** `kind = SUBSCRIPTION` is rejected for PREMIUM whatever its `audience` field says. |
| `renderer.ts` | Substitutes into the template's `compiledHtml` and escapes all text. It adds the visible date, the subject (= the lead headline, ≤ 90 chars), the preheader ("Plus N more: <2nd headline>", ≤ 110 chars), the non-removable footer (reason line, contact line and postal address; **no unsubscribe link of ours since 30 Oct 2026 — Mailercloud appends its own**) and the plain-text part. `withUtm(url, {campaign, content})` is the single UTM function: `utm_source=taxscan-digest&utm_medium=email&utm_campaign=digest-YYYY-MM-DD-free&utm_content=item3\|ad-<id>-slot2\|header\|footer` (`footer` is the footer's "Taxscan website" icon link, the one footer link that carries the UTM; owner, 16 Nov 2026). **Size budget:** rendered bytes + (number of links × 150 B for Mailercloud's tracking rewrite) must stay under `DIGEST_MAX_HTML_KB` (90). It warns at 75 KB. Over budget, the lowest-ranked MAIN items are dropped until the email fits, and the drop is logged. |
| `runner.ts` | `advanceRun()`, the state machine and the only door (§2.1). Each step first claims its row with a conditional update (`updateMany where state = X and (stepClaimedAt is null or older than 10 min)`), the same claim pattern as `Campaign.claimedAt`. |
| `retryPolicy.ts` | A pure function, `nextAttemptAt(firstFailureAt, attempts, cutoff)`: +1 m, +5 m, +15 m, then +1 h each, returning `null` at or past 17:00 IST. |
| `scheduler.ts` | node-cron `* * * * *` (tz Asia/Kolkata), guarded by an in-process single-flight lock. Creates today's run at T−75 (the first health check; *built task 13: T−60 in the original plan, moved so the 06:15 check has a run to record on*), runs the complaint-rate check once, the health checks, then from T−60 hands the run to `advanceRun` every minute. From 17:00 every tick runs the runner's cut-off sweep; an earlier day left open is swept too. One log line per state change. |
| `health.ts` | Calls `GET /v1/client/plan` at T−75 and at T−15, then hourly while a FATAL error is open; a pass after a FATAL-failed variant calls `advanceRun(run, 'health')`. Reads the webhook status (`GET /v1/webhooks/detail/{id}`) once a day when `MAILERCLOUD_WEBHOOK_ID` is set. |
| `webhook.ts` | Verifies the token, normalises the payload, writes EmailEvent (deduped) and upserts EmailSuppression. Answers 200 quickly for any event type it recognises or ignores. |
| `alerts.ts` | Sends one email per (run, kind) to active ADMIN users through the existing `defaultEmailSender` (ElasticEmail), and sends a matching "recovered" note. Never throws. The banner stays up even if the alert email itself fails. *Task 13:* "ready for approval" and "not approved yet" go to editors (active ADMIN **and** PUBLISHER users), once per run each, with a link to the Digests screen. |
| `testSend.ts` | Creates a `TEST-` draft and calls `testSend` for allowed internal addresses only. |

### 4.1 Selection, ranking, freeze (builder)

1. **Window** = `(previous run.builtAt, now]`, whatever state the previous run ended in, so afternoon
   stories appear exactly once, the next day. The window is capped at 72 h. On the first-ever run it is
   the last 24 h.
2. **Candidates:**
   - `Campaign` rows for portal `taxscan`, whose `url` is a taxscan.in article (the reports'
     `isArticleUrl`), with `sendQueue` QUALIFIED or FALLBACK.
   - REVIEW items are excluded unless an editor approved them. Approval moves them to QUALIFIED. This
     also excludes job posts and anything the duplicate-headline guard held.
   - Status may be DRAFT, SENT or EXPIRED. Whether an item was pushed is irrelevant to email; EXPIRED is
     usually retention, not deletion.
3. **Dedupe** by `articleKey()` (reused from `reports.ts`). This collapses morning-backfill clones and
   re-captures. It also drops any key already in a SENT or PARTIALLY_SENT digest for that audience in
   the last 90 days. This is the defence against upstream changes: when the CMS re-GUIDs, re-captured
   stories do not reappear.
4. **Rank** with a digest comparator, `rankDigest`: QUALIFIED before FALLBACK, then
   `authorityTier()` (the single definition in `classify.ts`: SC → Bombay HC → other HC → regulatory),
   then newest first. We **deliberately do not reuse `rankQualified`**: its first key (today before
   yesterday) is a pacing rule. Inside a 24 h digest window it would push yesterday's Supreme Court
   ruling below a 06:00 regulatory note.
5. **Roll-forward first.** If the previous run was SKIPPED, or a variant was PARTIALLY_SENT, FAILED or
   SKIPPED, take up to `DIGEST_ROLLFORWARD_ITEMS` (3) of that run's top frozen items for that audience.
   Exclude any key that is in today's list or already in a sent digest. These go in an **"In case you
   missed it"** section *inside* the normal item cap.
6. **Link check** each selected URL. This is fail-open (only 404/410 drop an item) and reuses
   `isUrlDeadDefault`.
7. **Guards:**
   - If there are fewer than `DIGEST_MIN_ITEMS` (5) MAIN items, the run is SKIPPED with
     `too_little_news`. Its items still roll forward.
   - If there are more than `DIGEST_SANITY_MAX_CANDIDATES` (150; normal is ~25–35 a day), the run is held
     for an editor even in auto mode. This is the 2026-09-28 re-platform scenario.
8. **Freeze:** write `DigestItem` rows and `builtAt`. Render both variants. Store `html`, `text` and
   `subject`. **Nothing re-renders after this point.**

---

## 5. Flags, env vars, schedule

All flags default OFF (except `DIGEST_APPROVAL_REQUIRED`, which defaults ON). Every value is read once at boot by
`parseDigestEnv` (`src/lib/env.ts`), so a change takes effect on the next deploy/restart. **Who sets it:** *Owner* =
a deliberate rollout decision, set by the owner on Railway (the order is in `docs/DIGEST_PILOT_RUNBOOK.md`);
*Owner (secret)* = a Railway secret, never in a file, chat or log; *Platform* = set once on Railway by whoever runs the
platform, from values the owner supplies; *Default* = leave unset unless there is a reason. Completed 23 Oct 2026
(task 12).

**Switches (the rollout order)**

| Variable | Default | What it does | Who sets it |
|---|---|---|---|
| `DIGEST_ENABLED` | `false` | Master switch. Off: the scheduler logs `[digest] disabled (set DIGEST_ENABLED=true to start)` — the line exists only in the new build, so it is the **marker that proves a backend-only deploy** — the Digests screen says "switched off", and every send/retry door answers "not enabled". On: builds, renders, creates **drafts**, previews; still sends nothing to an audience unless the next flag is on. Ads and Templates work whatever its value. | Owner |
| `DIGEST_SEND_LIVE` | `false` | Allows `schedule()` to the configured audiences. Off: a run stops at CREATED and the history shows "preview only". Send now is greyed out (409 `send_live_off`); **Retry now still works** (owner decision, 23 Oct 2026), and so does the health-check recovery: they resume a FAILED variant up to and including **creating its draft** (`is_publish "0"`) and never schedule (the runner's `preview_only` gate), so the shadow week can exercise recovery. **The rollback switch** from stage 2 on. | Owner |
| `DIGEST_APPROVAL_REQUIRED` | `true` | An editor must Approve before the send; unapproved at the cut-off = skipped (`not_approved`). Off = auto-send (owner decides before stage 4). The sanity hold (> `DIGEST_SANITY_MAX_CANDIDATES`) asks for approval whatever this says. | Owner |
| `DIGEST_FREE_MANUAL` | `false` | **Free goes out only on a manual push** (owner, 5 Nov 2026). On: Premium keeps its daily routine (approval, 07:30, cut-off). The Free version is still built, frozen, rendered and drafted every morning, but is **never scheduled by the tick, Send now, Retry or the health resume, in any approval mode**: the only door is **Send Free** on the Digests screen (`POST /api/digest/runs/:id/send-free`, cookie session, ADMIN or PUBLISHER, body `{confirm:true}`), pressed before the cut-off. One definition: `isManualOnly` in `holds.ts`; one gate: `scheduleBlocker` in `runner.ts` (`awaiting_manual_press`). **The press is stamped in `DigestSend.approvedAt` / `approvedByUserId`** (no new column); the run's Approve covers Premium only and never writes it for Free. `pressSendFree` checks every schedule gate first (quiet hours, cut-off, editor / sanity / complaint hold, `DIGEST_SEND_LIVE`, a built draft, the audience target and the audience guard) and refuses with a plain reason before anything is stamped; the stamp is a conditional update, so two presses give one send (the loser gets 409 `already_pressed`/`already_sent`); the schedule itself is the existing step, so the write-ahead markers, the provider lookup and the one-a-day rule still apply. An editor's HOLD or a complaint hold stops Free too. Unpressed at the cut-off: Free is SKIPPED with `lastError = manual_not_sent` (routine: no alert, no banner, no run skip reason, the run still reads "sent"); its top stories roll forward as any skip does. `ready_for_approval` / `not_approved_yet` (email and staff push) name Premium only. One audit action, `DIGEST_FREE_PRESSED` (audience + who; no address, no headline). Off = nothing changes. | Owner |
| `DIGEST_WEBHOOKS_ENABLED` | `false` | Off: `POST /api/webhooks/mailercloud/:token` answers 404 and the history's unsubscribe/bounce/complaint columns show "—". Never sends anything. | Owner |
| `DIGEST_RETENTION_ENABLED` | `false` | Nightly fold of `EmailEvent` > 90 days into `DigestSend.rolled*` and html nulled > 30 days (`docs/DIGEST_RETENTION.md`). Independent of `DIGEST_ENABLED`. Dry run: `npm run digest-retention`. | Owner |

**Mailercloud (secrets and sender)**

| Variable | Default | What it does | Who sets it |
|---|---|---|---|
| `MAILERCLOUD_API_KEY` | — | Sent as `Authorization: <key>` (no `Bearer`). Unset: the scheduler logs "not configured", test send says "not configured"; the app does not crash. Never in a log, error or `lastError`. | Owner (secret) |
| `MAILERCLOUD_WEBHOOK_TOKEN` | — | ≥ 32 characters (64 hex = `openssl rand -hex 32`), the last path segment of the webhook URL. Shorter = treated as unset (404). | Owner (secret) |
| `MAILERCLOUD_WEBHOOK_TOKEN_PREVIOUS` | — (empty) | Rotation only: the old token, still accepted until Mailercloud's webhook URL is updated; then unset it. | Owner (secret) |
| `MAILERCLOUD_SENDER_NAME` / `_SENDER_EMAIL` / `_REPLY_EMAIL` | — | From name, From address (must be a verified sender in Mailercloud) and the monitored reply address. A `noreply`-style address is refused at boot and at build. | Platform |
| `MAILERCLOUD_WEBHOOK_ID` | — (optional) | Task 13. The id of our webhook in Mailercloud. Set: `health.ts` reads its status once a day (`GET /v1/webhooks/detail/{id}`; inactive → `webhook_disabled` alert + banner; an unreadable answer is retried at the next health slot, never taken as "off"). Unset: only the liveness check watches the webhook. Not a secret. | Platform |

**Audiences (fail closed)**

| Variable | Default | What it does | Who sets it |
|---|---|---|---|
| `DIGEST_FREE_LIST_IDS` | — | Mailercloud list id(s) for the Free digest (comma-separated). Required unless `DIGEST_FREE_SEGMENT_IDS` is set; **never both** (see below). | Platform |
| `DIGEST_FREE_SEGMENT_IDS` | — | **Free targets this Mailercloud segment (comma-separated ids) and nothing else** (brief 2026-11-07-free-digest-segment). The target is exactly `{ listIds: [], segmentIds, tagIds: [], excludeListIds: [], excludeTagIds: [] }`: the segment's own rules carry every exclusion, so no premium exclude is needed, no derived tag and no Former tag is added (also with `DIGEST_AUDIENCE_FROM_CMS` on; the send guard on the press is unchanged), and `DIGEST_FREE_EXCLUDE_*` are ignored. The draft's body is the same shape Premium's segment target has used since 6 Nov (`segments: [id]`, empty `list_ids`, `tag_ids`, `exclude_*`). **Unset = the list + exclude path, byte for byte.** `audienceTarget` refuses (`config_invalid`, plain reason naming the settings) when: (1) it and `DIGEST_FREE_LIST_IDS` are both set, because Mailercloud may treat the two as a union and mail the whole list; (2) `DIGEST_FREE_MANUAL` is not on, because a segment means real readers and they are only ever mailed on a press; (3) a Free segment id is also in `DIGEST_PREMIUM_SEGMENT_IDS`. **A refusal stops the whole morning build, Premium included** (`audienceTarget` runs for both versions in `buildConfigProblems`; fail closed, with the existing `config_invalid` alert), so change this setting only outside 06:15–17:00 IST. The Digests screen gets one safe boolean (`freeTargetsSegment`, never the id); the Send Free confirm then adds a line telling the person to refresh the segment in Mailercloud and read its count first, its title reads "Free: the Free segment" with no number, and its first sentence says "the Free segment". A draft's `segments_contact_count` is not a live count (it read 2 on the Premium draft of 6 Nov, long after the segment held ~1,900): refresh the segment in Mailercloud and read its own count. | Platform |
| `DIGEST_FREE_EXCLUDE_LIST_IDS`, `DIGEST_FREE_EXCLUDE_TAG_IDS` | — | The premium exclude. **At least one is required**: without it the Free campaign is never created (`config_invalid`). Not used (and not required) when `DIGEST_FREE_SEGMENT_IDS` is set. | Platform |
| `DIGEST_PREMIUM_LIST_IDS` / `_SEGMENT_IDS` / `_TAG_IDS` | — | Who the Premium digest goes to; at least one is required. | Platform |
| `DIGEST_TEST_RECIPIENTS` | — | Addresses (comma-separated) allowed to use "Test send to me". The viewer's own login address must be listed. Never logged. | Platform |
| `DIGEST_POSTAL_ADDRESS` | — | The footer's postal address. **Required**: the build fails closed when empty. | Platform |
| `AUDIENCE_FREE_READERS` | `false` | CMS audience sync (brief 2026-11-08-free-cms-readers): a CMS `free` account whose consent is not `false` gives its address the role FREE, stored and tagged `TS Free reader (auto)` in Mailercloud, so a Free segment can include it. Off: a `free` account stays NONE. Not a digest setting: the digest reaches these readers only through `DIGEST_FREE_SEGMENT_IDS`. Order: `docs/DIGEST_PILOT_RUNBOOK.md` "Free to CMS free readers". | Owner |
| `AUDIENCE_MC_TAG_FREE` | — | The Mailercloud tag id of `TS Free reader (auto)`. Unset with `AUDIENCE_FREE_READERS` on: a boot warning and no FREE writes (Premium / Former go on). | Platform |
| `AUDIENCE_FREE_ADMIT_PER_DAY` | `0` | Most new FREE members admitted into Mailercloud per IST day (those Mailercloud already holds first). `0` = none admitted, no Mailercloud call for any. Removals are never capped. | Owner |
| `AUDIENCE_PULL_PAGE_PAUSE_MS` | `2000` | The wait between CMS list pages in both audience pulls (owner, 8 Nov, at the CMS's request). `0` = no pause. | Default |

**Timing and content**

| Variable | Default | What it does | Who sets it |
|---|---|---|---|
| `DIGEST_SEND_AT` | `07:30` | IST send time. **Refused at boot** (scheduler not started, `config_invalid`) if inside quiet hours or not before the cut-off. | Default |
| `DIGEST_BUILD_LEAD_MINUTES` | `60` | Build + draft at T−60 (06:30), so failures surface before the send. | Default |
| `DIGEST_CUTOFF` | `17:00` | IST. After it nothing is scheduled; unsent variants are skipped and roll forward. Owner ruling. | Default |
| `DIGEST_MAX_ITEMS` / `_MIN_ITEMS` / `_ROLLFORWARD_ITEMS` | `15` / `5` / `3` | Story cap; fewer MAIN stories than the minimum = `too_little_news` skip; ICYMI stories carried from a skipped/partial day. | Default |
| `DIGEST_SANITY_MAX_CANDIDATES` | `150` | More candidates than this (normal ~25–35) holds the run for an editor even with approval off (the re-platform guard). | Default |
| `DIGEST_STAFF_PUSH_ENABLED` | `true` | Task 14. Default on is **the owner's decision** (2026-10-23). Kill-switch for the staff push notifications (the editor alerts `ready_for_approval` / `not_approved_yet` as a web push to every opted-in staff device). Default **on** because it cannot send anything by itself: nothing is pushed unless `DIGEST_ENABLED` is on AND a staff member tapped "Notify me on this device". `false` stops the pushes; the emails are unaffected. Jest forces it off (`setup.ts`). | Default |
| `DIGEST_COMPLAINT_HOLD_PCT` | `0.3` | Task 13 (§8 last row). The previous send's spam-complaint rate (complaints ÷ delivered, %, per version) **above** this holds the next day's run for an editor's approval even with approval off. An unknown rate (no webhook proof, or no delivered count) never holds; it shows on the banner while sending is live. | Default |
| `DIGEST_MAX_HTML_KB` / `_HTML_WARN_KB` | `90` / `80` | Size budget (html + 150 B per link for Mailercloud's tracking rewrite): warn / refuse. Gmail clips at ~102 KB. | Default |
| `DIGEST_MAX_IMAGE_KB` | `600` | Distinct ad-image weight per email; above it the build logs a warning (never refuses). | Default |
| `DIGEST_ASSET_BASE_URL` | `https://push.taxscan.in` | Where `/email-assets/<sha>.<ext>` and `/email/…` (logo) are served from. https, no trailing slash. | Default |
| `DIGEST_HTML_RETENTION_DAYS` / `EMAIL_EVENT_RETENTION_DAYS` | `30` / `90` | Frozen html kept / webhook events kept before the fold. | Default |
| `DIGEST_RETENTION_CRON` / `_BATCH` / `_MAX_BATCHES` | `45 3 * * *` / `1000` / `50` | The retention sweeper's schedule (IST) and batch limits. | Default |

**Shared with push (not digest-specific, but the digest depends on them)**

| Variable | Default | What it means for the digest | Who sets it |
|---|---|---|---|
| `QUIET_HOURS_START` / `QUIET_HOURS_END` | `23:00` / `07:00` | The night rule: `schedule()` is never called inside it, on any door; `DIGEST_SEND_AT` inside it is refused at boot. | Platform (already set for push) |
| `ALLOWED_PUSH_HOSTS` | taxscan.in + academy/shop | The one allowlist for article, ad and template links (ads also need https). | Platform (already set) |
| `ELASTICEMAIL_API_KEY` / `EMAIL_FROM` / `EMAIL_FROM_NAME` | — | The **alert** channel (deliberately not Mailercloud). Without it alerts are banner-only. | Platform (already set for reports) |
| `ADMIN_TOKEN` | — | Bearer for curl on the same doors (same gates). | Platform (already set) |
| `E2E_MOCK_SENDER` | unset | **Local only**: an in-memory Mailercloud stand-in. Refused in production. | Never on Railway |

**Daily timeline** (IST, with the default 07:30 send):

| Time | What happens |
|---|---|
| 06:15 (T−75) | Today's run is created; the previous send's complaint rate is checked once (hold above `DIGEST_COMPLAINT_HOLD_PCT`); health check; the daily webhook status read (with `MAILERCLOUD_WEBHOOK_ID`) |
| 06:30 (T−60) | Build, freeze, render, create both drafts (failures retry +1/+5/+15 min, then hourly). In approval mode (or a sanity/complaint hold), editors get a "ready for approval" email (in preview mode: "ready to review"). |
| 07:15 (T−15) | Health check; then hourly while a FATAL error is open (a pass resumes a FATAL-failed variant) |
| 07:30 (T) | Schedule (send now) if approved, or when approval is not required |
| +10 m, +30 m, +60 m, then hourly | Verify the send (status poll; a `campaign_sent` webhook brings the next poll forward) |
| 08:30 (T+60) | "Not approved yet" email to editors, once, while sending is live and an approval is still pending |
| 17:00 | Cut-off sweep: anything not SCHEDULED or SENT is marked SKIPPED, and alerts go out |
| 03:45 | Nightly retention: fold EmailEvent rows, null old html |

We call `schedule` with **"now" at T** rather than passing a future `scheduled_at` when the draft is
created. This avoids the open question of which timezone `scheduled_at` uses, and it keeps the approval
gate on our side.

---

## 6. API endpoints

All routes live in a new `src/routes/digest.ts`, mounted at `/api/digest`. "Any user" means a cookie
session or the `ADMIN_TOKEN` bearer (`requireBearerOrUser()`). "Admin" means `requireBearerOrUser(['ADMIN'])`.

| Method and path | Gate | |
|---|---|---|
| `GET /status` | any user | Banner payload: today's derived state, last error, whether the webhook is alive, whether config is valid. |
| `GET /runs?days=14` · `GET /runs/:id` | any user | History; detail with items, variants and placements. |
| `GET /runs/:id/preview/:audience` | any user | The frozen HTML, served with `Content-Security-Policy: sandbox` and shown in a sandboxed iframe. |
| `GET /preview/today/:audience` | any user | Before the build: a **dry-run** preview that is not persisted and not frozen. |
| `POST /runs/:id/approve` · `/hold` · `/unhold` | any user (recommendation; see §12) | Audited. |
| `POST /runs/:id/retry` · `/send-now` | any user | Through `advanceRun` only. `send-now` requires `confirm: true`, which the SPA sends from ConfirmPush. |
| `POST /runs/:id/test-send` | any user | `{audience, to[]}`; every recipient must be an active user or in `DIGEST_TEST_RECIPIENTS`. |
| `GET/POST /templates`, `PUT /templates/:id`, `POST /templates/:id/{validate,preview,test-send,activate,schedule,archive}`, `POST /templates/revert/:audience` | admin | `activate` refuses a template that fails validation. |
| `GET/POST /ads`, `PUT /ads/:id`, `POST /ads/:id/archive`, `POST /ad-images` | admin | `ad-images` uses `express.raw({limit: '200kb'})` on that route only. The global JSON limit stays at 64 KB. |
| `GET /email-assets/:sha.(jpg\|png)` | **public** | `Cache-Control: immutable`, `Cross-Origin-Resource-Policy: cross-origin`. |
| `POST /api/webhooks/mailercloud/:token` | **public**, token, rate-limited | A wrong token gets 404. The token comparison is timing-safe. |

**New `AuditAction` values:**

- `DIGEST_APPROVED`, `DIGEST_HELD`, `DIGEST_SEND_NOW`, `DIGEST_RETRY`, `DIGEST_TEST_SENT`
- `DIGEST_SCHEDULED` (system), `DIGEST_SKIPPED` (system)
- `DIGEST_TEMPLATE_SAVED`, `DIGEST_TEMPLATE_ACTIVATED`, `DIGEST_TEMPLATE_ARCHIVED`, `DIGEST_TEMPLATE_REVERTED`
- `DIGEST_AD_SAVED`, `DIGEST_AD_ARCHIVED`

---

## 7. Admin screens (Vue SPA)

All three screens use the existing visual system, `stack` tables on phones and `useApi`.

- **Digests:**
  - A "Today" card with the derived state, the next attempt time, and the last error in plain words.
  - Free and Premium tabs, each previewing the frozen email (or the dry run before 06:30) at
    **phone 375, tablet 768 and desktop 1024** widths in sandboxed iframes, with the subject, preheader
    and size shown.
  - Buttons: **Approve**, **Hold**, **Test send to me**, **Send now** (ConfirmPush, worded "Send today's
    digest to ~N readers now?" with Cancel focused) and **Retry now**. Retry now is shown only on a
    FAILED variant before 17:00.
  - A 14-day history table: date, state per variant, items, reached, unsubscribes, spam reports,
    bounces, opens (marked "trend only").
  - The same amber banner pattern as the Reports email banner, also shown on the Dashboard while today's
    digest is not sent past T+30 m, or when config, health or the webhook is failing.
- **Templates:**
  - A list by audience, with status chips Draft / Active / Scheduled / Archived.
  - An editor with a source pane, a live preview using real recent data at three widths, and a
    validation checklist that blocks activation: alt text on every image, unsubscribe tag, postal
    address, preheader, and size at or under the budget (with a warning band).
  - Activate (confirm), Schedule for dates, Archive, **Revert to previous** (one click, audited), and
    Test send.
- **Ads:**
  - A list with each ad's status, window, audience, slots, priority and "default for slot N".
  - Upload one creative (JPEG/PNG, 1200 px wide, ≤150 KB) and enter headline/alt, body, CTA text and a
    link. The link is rejected if it is not on the allowlist. A preview shows the UTM that will be
    appended.
  - A per-slot coverage check: "Slot 3 — Premium: no eligible ad and no default ✗". This error stops
    the build, so it is shown on this screen, not discovered at 06:30.

**Phone rules (existing):** 16 px fields, the hamburger menu below 1200 px (was ≤1024 px; widened in task 7 when the Digests, Ads and Templates entries made the bar wrap — `admin/src/styles/app.css`), and full-size confirm buttons.

---

## 8. Failure modes

| Failure | Detection | Behaviour | Alert |
|---|---|---|---|
| Health check fails at T−75 or T−15 | `health()` error | The run continues; the send attempt decides. FATAL (key rejected, plan): re-checked hourly until it passes. *Built task 13.* | Email + banner ("Mailercloud unreachable / key rejected"); a "answering again" note when it passes (only if the failure was emailed) |
| Build throws (DB blip) | Exception in builder | `BUILD_FAILED`, retry policy, window recomputed on retry | After the 3rd failure |
| Too little news | MAIN < 5 | SKIPPED `too_little_news`; items roll forward | Banner info only (not an error) |
| Sanity guard (re-platform) | candidates > 150 | Hold for an editor; at cut-off SKIPPED `sanity_hold_expired` | Email at once |
| Slot unfillable, no postal address, no premium exclude | Config validation at build | `config_invalid`, **no create** | Email at once |
| Create: 429, 5xx or timeout before send | RETRYABLE | +1/+5/+15 m, then hourly to 17:00 | Email on the first failure, then on recovery |
| Create: ambiguous timeout | AMBIGUOUS | Never re-created blindly: look the draft up by its unique name (`findCampaignByName`) and adopt it, or create only if none exists. Without a lookup: FAILED until a human Retry now. `mcCampaignId` is persisted the moment a create returns. | Email (names the draft) |
| 401, 400, 9002 | FATAL | **No retry.** The health check polls hourly; on recovery before 17:00, `advanceRun` resumes the same frozen version | Email at once |
| Schedule fails | RETRYABLE / AMBIGUOUS | Check `status(id)` first; if it is already scheduled or sending, advance. Otherwise re-schedule the **same id**. A second campaign is never created. | Email |
| Scheduled, but not sent after 3 h | Status poll | FAILED → re-issue schedule on the same id, within the window | Email |
| Mailercloud stops partway | `campaign_error` webhook or status with `reached < targeted` | PARTIALLY_SENT; no re-send; top 3 go to tomorrow's ICYMI for that audience | Email + banner |
| Not approved by T | Approval PENDING | Wait; the tick re-checks every minute; at 17:00 SKIPPED `not_approved` | Banner from T; email to editors at T+60 m, once (*built task 13*; live mode only) |
| Cut-off passes in any non-sent state | 17:00 sweep | SKIPPED `cutoff_passed`; roll forward | Email |
| Our app down at T | Next tick after restart | It is just a late attempt; same version; before 17:00 | Banner |
| Two containers during deploy | Step claim (`stepClaimedAt`) | The second container sees the claim and does nothing | — |
| Webhook deactivated by Mailercloud | Daily webhook status check (with `MAILERCLOUD_WEBHOOK_ID`, *task 13*); or SENT by poll with no `campaign_sent` webhook within 2 h | Polling still verifies sends; suppression copy lags | Email + banner ("re-enable webhook") |
| Webhook replay or duplicate | `dedupeKey` unique | Ignored, 200 | — |
| Opt-out webhook without a readable address | `no_address` count per delivery | 200 (a retry would not help); a daily `NO_ADDRESS` row, no PII; not suppressed in our copy (Mailercloud still honours its own list) | Log warning + banner for 24 h |
| Reader re-subscribes (CMS Feed 1 consent newer than the suppression) | Feed 1 task | An explicit opt-in dated after `lastSeenAt` deletes the suppression (UNSUBSCRIBE, HARD_BOUNCE or SPAM; never MANUAL), `RESUBSCRIBE` event + audit by hash; stale consent state lifts nothing | — |
| ElasticEmail itself down | Alert send fails | Logged; the banner is the backstop | Banner |
| `DIGEST_SEND_AT` set inside quiet hours | Boot validation | Scheduler not started | Boot log + banner `config_invalid` |
| Complaint rate > 0.3% on a send | Webhook counts / reached (`digestSendStats`), judged once when the next run opens (06:15) | Hold tomorrow's run for approval even if approval is off; not approved by 17:00 → SKIPPED `complaint_hold_expired`. An UNKNOWN rate (no webhook proof, no delivered count, or a send still unconfirmed at the cut-off) never holds. **Owner decision 2026-10-23: the rule stays as built** — judged once at 06:15, on the most recent earlier run (≤ 7 days) with a send that went out or was unconfirmed at the cut-off, rate = complaints ÷ reached per version, and one version's breach holds both. *Built task 13.* | Email naming the rate + banner; an unknown rate shows on the banner while live, naming an unconfirmed send as the cause |
| Two campaigns with our exact name (copied by hand) | Name lookup finds 2 | Nothing created or sent; retried on the policy, so it carries on once a person deletes the extra one (*task 13*) | Email + banner ("Two campaigns named … exist; delete the extra one") |
| Adopted a Mailercloud DRAFT this database never tried to create (a restore, a hand-made campaign) | A create attempt with no earlier `createSentAt` (this database never called create for it) finds a draft by name, or its status cannot be read | Adopted, never scheduled without a person's approval of that version, in any mode (*owner decision A, task 13; narrowed 2026-10-23*). A draft found on a LATER attempt (our create's reply was lost) is ours: adopted and carried on, no extra approval | Email + banner ("…which this system did not create … — check it before approving"); none for our own lost create |

---

## 9. Security and privacy

- **Links:** every article and ad link must pass `isAllowedPushUrl()`, the same allowlist and the same
  function push uses. This is checked when an ad is saved *and* again at render, where a non-allowlisted
  item is dropped. UTM parameters are added at render only.
- **Roles:** ~~Templates and Ads are ADMIN-only.~~ *Superseded 29 Oct 2026: publishers too (see §12).* Templates hold raw HTML, so all previews render in
  `sandbox` iframes with a CSP sandbox header and never in the SPA's own origin context. Every approve,
  hold, send-now, retry, test send, template change and ad change writes an audit row.
- **Webhook:** Mailercloud offers no signature, so the URL carries a 256-bit secret token. The route
  is public but rate-limited, compares the token in constant time, and is off unless
  `DIGEST_WEBHOOKS_ENABLED`. Because the token is in a URL path, it may appear in edge access logs. To
  rotate it: set a new value on Railway, then update the webhook URL in Mailercloud. Accepting the old
  and new tokens for a while makes the change painless.
- **Secrets:** `MAILERCLOUD_API_KEY` and `MAILERCLOUD_WEBHOOK_TOKEN` exist only as Railway secrets. The
  client never puts the key into an error message, a log line or `lastError`.
- **PII:**
  - Email addresses are **never logged**.
  - `EmailEvent` stores only a SHA-256 of the normalised address.
  - `lastError` and alert texts pass through a redactor that masks anything email-shaped.
  - `EmailSuppression` holds addresses because an opt-out must be matchable and exportable. It is shown
    as a count only in phase 1.
  - Test sends can reach only internal addresses.

---

## 10. Testing and rollout

**Unit and integration tests.** These use a `FakeSender` with scriptable failures per step, plus one
HTTP-level fake of Mailercloud: a local Express server on an ephemeral port that exercises the real
`mailercloud.ts`. The HTTP fake checks the auth header has no "Bearer", backoff with jitter on 429/5xx,
timeouts, and the mapping of 401/400/9002 to FATAL. Run these under the standing resource rule (one
suite run at a time, `maxWorkers: 2`).

Each gate is pinned **in both directions**:

| Gate | Blocks | Allows |
|---|---|---|
| Quiet hours | Send at 06:59 IST | 07:00 |
| Cut-off | 17:00 → SKIPPED | 16:59 still attempts |
| Approval | Unapproved → no schedule | Approved → schedule called once |
| One per day | Second `advanceRun` after SCHEDULED or SENT calls nothing | — |
| Same id on retry | Retry after a schedule failure never calls `createDraft` again | Stored id reused |
| Free audience | Free campaign without a premium exclude is never created | Payload carries the exclude |
| Premium ads | A SUBSCRIPTION ad never reaches PREMIUM, even with `audience: ALL` | It still reaches FREE |
| Allowlist | Off-host ad link rejected | Allowlisted host accepted |
| Webhook token | Wrong token → 404, no row | Right token → 200, row written once on replay |

Selection and failure-handling tests:

- **Re-GUID scenario:** a new Campaign row with the same trailing id as an item in yesterday's digest is
  excluded.
- **Roll-forward:** a skipped day's top 3 appear in ICYMI tomorrow, and never if already sent.
- **Partial send:** ICYMI goes to the affected audience only.
- `nextAttemptAt` is checked against a table of cases, including attempts that land on the 17:00
  boundary.
- **Size:** the 12 longest headlines from fixtures plus 3 ads plus link overhead stay under 90 KB.
- `digestRunState()` gives the same answer for every combination of states.

**Mutation checks:** each of these edits must make at least one test fail.

- Flip the quiet-hours comparison
- Change `<` to `<=` at the cut-off
- Delete the `mcCampaignId` reuse branch
- Remove the premium exclude
- Remove the SUBSCRIPTION guard
- Drop the 90-day dedupe
- Let a test send call `schedule`

**Rollout (each stage is a deliberate flag or config change on Railway):**

1. **Shadow week:** `DIGEST_ENABLED=true`, `DIGEST_SEND_LIVE=false`. The digest builds, renders and
   creates drafts daily; nothing reaches readers. Editors compare it with the hand-made digest. Verify
   the boot marker, health checks, size and alerts (force a 401 with a bad key on a test run).
2. **Internal list:** `DIGEST_SEND_LIVE=true`, with both audiences pointed at an internal Mailercloud
   list of about 10 staff addresses, and approval required. One week. On a **real delivered** email
   (not a test send), check: RFC 8058 one-click headers, Gmail not clipping, and rendering in Gmail web
   and app, Apple Mail iOS, Outlook desktop and web, and Yahoo. Exercise the webhook with an
   unsubscribe from a staff address.
3. **Engaged pilot:** Free = a segment of ~1,000 recent openers; Premium = ~200 members. Approval stays
   on for 1–2 weeks. **These people must be excluded from the hand-made daily digest in Mailercloud**,
   or they get two digests a day. Watch spam complaints (<0.1%), unsubscribes and bounces per send.
4. **Full:** Free ≈ 10,066 and Premium ≈ 2,700. The hand-made daily digest stops for these lists.
   Whether approval stays on is the owner's choice (§12).

---

## 11. Load estimate

- **Recipients:** at most ~12,766 a day (10,066 Free + ~2,700 Premium). That is ≈ 3.83 lakh emails a
  month, all sent by Mailercloud.
- **Our calls to Mailercloud:** about 20–40 a day (2 health checks, 2 creates, 2 schedules, ~10 status
  polls, report pulls, occasional test sends). That is far under 50 req/s.
- **Webhooks in:** at ~0.1–0.3% unsubscribes plus bounces and spam reports, roughly 20–60 a day, plus 2
  `campaign_sent`.
- **Database growth:** about 15 DigestItem, 2 DigestSend, 6 placement and ~50 EmailEvent rows a day.
  Frozen html is ~2 × 50 KB a day, kept 30 days, so about 3 MB. Negligible next to `ArticleReadStat`'s
  2.2 MB a day.
- **CPU:** rendering is string substitution. MJML, if approved, runs only when a template is saved.

---

## 12. Decisions

**Approved by the owner (2026-10-22):**

- **Provider: to be confirmed by the owner when the API is set up.** This document details the Mailercloud
  campaign-v2 route. All provider calls sit behind the `DigestSender` interface (`health`, `createDraft`,
  `schedule`, `status`, webhook parsing), so a different sending API can be plugged in by writing another
  implementation of that interface; the builder, renderer, runner, retry rules, templates, ads and
  admin screens do not change. Task 2 (§13) waits for this confirmation; task 1 does not depend on it.
- **Send time: 07:30 IST** (the build runs at 06:30; the cut-off at 17:00 IST). **All digest times are IST**,
  computed by our own scheduler; Mailercloud is only ever told to send "now", so its `scheduled_at`
  timezone does not matter.
- **Pilot:** an internal list, then a small engaged segment. If approval is missing at send time, the
  digest **holds until the cut-off**, then skips. Auto-send is decided before going to full.
- ~~**MJML** approved, on condition that one Railway build is verified on a branch first.~~ **Superseded 23 Oct
  2026: MJML is not adopted for now** — see below.
- **Roles:** publishers may approve, hold, Send now and Retry (like Push now); ~~Templates and Ads are admin-only.~~ *Superseded 29 Oct 2026: publishers too (see §12).*
- **Item cap 12**, minimum 5. **Content:** queue-approved items only (no unreviewed explainers or job posts).
- **Reply address:** a monitored address on the verified sending subdomain, replacing `noreply@`.
- **Ad images:** validated (≤ 1200 px wide, ≤ 150 KB), not resized; hosted at `push.taxscan.in/email-assets`.
- **ICYMI after a partial send:** accepted (readers already reached may see 2–3 stories again, labelled).
- **Grace period before "expired"** (later phase): a setting, default 7 days.

**Decided 22 Oct 2026 (after the CMS team's reply on data feeds):**

- **Audiences and consent.** The **Premium digest is part of the paid subscription** (a service email): every
  active paid member, including the grace period, receives it whatever their newsletter opt-in, with a footer
  line "You're receiving this daily digest as part of your Taxscan Premium subscription" and a working
  unsubscribe that stops only the digest. The **Free digest** goes to newsletter subscribers, free sign-ups and
  expired members on the basis of consent given at sign-up. **Always excluded:** an explicit
  `marketing_consent = false`, anyone unsubscribed, hard bounces and spam complaints. The consent rule is a
  single setting so it can be tightened later.
- **Ads.** Only taxscan's own products (Academy, Shopscan), never outside advertisers. Every Premium member
  sees the normal house ads; never the subscription ad (its slot is refilled from the pool).
- **Article identity.** Stories written in the new CMS carry no number in their URL (checked: 0 of 70 recent
  captures), so `articleKey()` currently falls back to the URL. When the CMS feeds arrive, identity moves to
  the CMS `article_id` (plus `url` and `legacy_id`). Requested: `article_id` as an extra RSS field without
  changing `<guid>`.
- **Ranking signal.** Within a group, organic reads per hour (views minus push views) — see §4.1 and the task 4
  notes. Reads come through a swappable `ReadsSource`: GA4 today, CMS view counts (bots excluded, push views
  split) when Feed 2 exists, with GA as the fallback.

**Decided 23 Oct 2026 (owner):**

- **MJML: not adopted for now.** Templates are plain email HTML. The lazy MJML seam in `templates.ts` stays
  (`format` HTML | MJML, `loadMjml()` at save time only); the Templates screen offers HTML only, and an MJML
  template sent through the API fails to compile with "MJML is not available in this build: templates are
  plain email HTML", which blocks activation. Adding MJML later needs the owner's go-ahead, `mjml@5.4.1`
  (Node ≥ 20.18) and one verified Railway branch build.
- **Built-in fallback at send time.** If the resolved custom template cannot be rendered while a variant is
  built, that variant is rendered with the built-in template instead (`templateId` null), and one
  `template_fallback` alert (email + banner) names the template and the reason. Only for failures that are the
  template's: never for ads, items, link checks or DB errors.
- **A later-rendered variant needs its own approval.** In approval mode, a variant rendered after the run was
  approved (the `contentPendingAt` path) is never covered by the run's approval.
- **Reader text never carries a live merge tag** (`{{…}}` in a headline, excerpt, ad text, subject or
  preheader is neutralised).

**Decided 29 Oct 2026 (owner):** **Ads and Templates are open to publishers as well as admins** ("Let us give publisher access to Digests, Ad and Templates too" — so a publisher can run the digest trial end to end). This reverses the 22 Oct "Templates and Ads are admin-only" decisions above and in §9; Users, report recipients and the subscriber endpoints stay ADMIN-only, and the digest alert emails still go to the same recipients.

**Still open (owner checks in the Mailercloud account; do not ask Mailercloud support):**

1. Are API access and the Email API included in the current plan, or billed separately?
2. Do **live** campaign sends carry RFC 8058 one-click unsubscribe? (Also a rollout gate; §1 defect #1.)
3. Before stage 2: the exact unsubscribe merge tag; that `mailing_preference` shows a preference link;
   whether a v2 draft (`is_publish "0"`) can be scheduled through v1 `schedule/{id}`; that re-scheduling a
   scheduled or sent campaign is rejected or a no-op, never a second send; the campaign status values;
   whether there is a webhook-status read endpoint; that the campaign-list `search` finds a campaign by its exact name in every status (draft, scheduled, finished) — the restore guard depends on it.
4. Can a batch upsert re-subscribe an unsubscribed contact? Tested on internal addresses before any contact
   sync (later phase). Phase 1 never writes contacts.
5. Pilot membership: the internal addresses and the engaged segment. **Pilot readers must be removed from
   the hand-made Mailercloud digest**, or they get two digests a day.

---

## 13. Task breakdown (build order)

Each task is small, lands on `develop` behind the flags, and is Developer → QA. No pushes or merges by
agents.

1. **Flags and skeleton.** Add the env parsing for §5, the migration (DigestRun, DigestSend, enums, the
   audit values) and a `scheduler.ts` that only logs.
   *Accept:* with flags OFF the boot log shows `[digest] disabled …`. With `DIGEST_ENABLED=true` and no
   key, it logs "not configured" and does not crash. A send time inside quiet hours is refused at boot.
2. **Mailercloud client behind `DigestSender`.** Implement `health`, `createDraft` (`is_publish "0"`),
   `schedule`, `status`, `report` and `testSend`, with error classification, jittered backoff and the
   HTTP fake.
   *Accept:* tests prove there is no Bearer prefix, that 429→retry→success works, that 401/400/9002 are
   FATAL with no retry, and that a timeout on create or schedule is AMBIGUOUS. The key never appears in
   errors.
   *Built 2026-10-22 (`mailercloud.ts`, `createMailercloudSender(env)`; tests `digestMailercloud` against a
   local fake HTTP server + `digestMailercloudRunner`, one `advanceRun` happy path with the real client).
   Endpoints checked against the published OpenAPI files: `GET /v1/client/plan` (health), `POST
   /v2/campaign/save` (draft), `POST /v1/campaign/schedule/{id}` (no `scheduled_at`), `GET /v1/campaign/{id}`
   (status + report from `report_summary`), `POST /v1/campaign/testmail/{id}` (one per address), `POST
   /v1/campaign/list` with `search` (exact-name `findCampaignByName`; an unreadable or over-long answer
   throws, never "not found"; since 2026-10-23 QA, two campaigns with the exact name on a page also throw — never
   "adopt the first"). Status map: Draft → DRAFT; Scheduled/Rescheduled/Queued/Processing →
   SCHEDULED; Sending/Paused → SENDING; Finished → SENT; Aborted/Failed → FAILED; anything else throws.
   Still to confirm in the account (open question 3): `targeted`/`reached` = `queued_total`/`sent`; code
   9002 / quota wording on campaign calls; that the list search includes drafts. Not wired to a cron yet.
3. **Retry policy and runner state machine** (with FakeSender and fixed placeholder content).
   *Accept:* the both-direction tests for quiet hours, cut-off and one-per-day pass; the stored id is
   reused; the step claim blocks a second runner; `digestRunState()` is checked against a table.
   *Built 2026-10-22 (`runner.ts`, `retryPolicy.ts`, `runState.ts`, `sender.ts`, TEMPORARY
   `placeholderContent.ts`; tests `digestRunner` + `digestRetryPolicy`). Resolutions of this document:*
   - **Governing rule: `schedule()`/`createDraft()` only when we can PROVE they were not already called
     for that variant.** Proof is a write-ahead marker (`DigestSend.scheduleAttemptedAt` /
     `createAttemptedAt`, migration `20261022135030_digest_step_markers`) set in the same atomic claim
     update, before the provider call. A set marker (ambiguous reply, crash, stale takeover, Retry now,
     Send now) means "ask the provider first": `status()` (accepted → SCHEDULED, DRAFT → schedule again,
     FAILED → terminal, unknown → no call + `schedule_unconfirmed` alert) or `findCampaignByName`
     (adopt, or create only if none exists). Every decision is taken from a row re-read after its claim.
   - **AMBIGUOUS create is never repeated blindly** (stricter than the §8 row): `DigestSender` gains an
     optional `findCampaignByName(name)`; task 2 should implement it. Without it, the variant goes FAILED
     with an `ambiguous_create` alert naming the draft; only a human Retry now / Send now creates again
     (worst case an inert orphan draft: only the saved id is ever scheduled). The create marker is cleared
     only when the provider provably did not act (FATAL, 429, or no HTTP reply); a 5xx keeps it.
   - Each step keeps its own retry sequence (`stepAttempts` / `stepFirstFailureAt`): +1, +5, +15, then
     +75, +135 … min from that step's first failure. Create out of time → SKIPPED (no id, nothing could
     send). Schedule out of time → no more calls; the 17:00 sweep asks the provider and skips only on DRAFT.
   - Quiet hours and the cut-off are re-checked on a fresh clock immediately before `schedule()`.
   - The cut-off sweep skips a variant only when it was provably never scheduled (marker null) or the
     provider says DRAFT; otherwise SCHEDULED/SENT, or FAILED `not_confirmed_by_cutoff` + alert. A
     SCHEDULED variant gets one last `status()`.
   - **A campaign the provider reports FAILED is terminal for the day** (Retry now / Send now / health
     return `refused` with the reason): re-scheduling waits for open question 3. A known reach > 0 is
     PARTIALLY_SENT; an unknown reach stays null. The §8 "re-issue schedule after 3 h" is not built.
   - Alerts are recorded as markers in `DigestRun.alerts` (`{kind: {raisedAt, sentAt: null, …}}`, one
     per kind per run, atomic SQL); task 6 sends them. Build retries on `BUILD_FAILED` were per tick until
     the task 9 follow-ups (2026-10-23) put them on the retry policy. `lastError` redaction masks plain and %40 addresses, key/token/
     Authorization parameters and the configured API key value.
   - No cron calls `advanceRun` yet; `scheduler.ts` is still log-only.
4. **Builder.** Window, candidates, `rankDigest`, `articleKey` dedupe (90 days), link check, minimum and
   sanity guards, roll-forward, freeze (DigestItem).
   *Accept:* the re-GUID, roll-forward, too-little-news and sanity tests pass. `EXPLAIN (ANALYZE,
   BUFFERS)` of the candidate query on prod (read-only) is recorded in the PR.
5. **Renderer v0** with one built-in default template in code. Subject, preheader, date, footer
   (address and unsubscribe tag), plain text, `withUtm`, size budget.
   *Accept:* the fixture of the worst case stays under 90 KB, every link is on the allowlist and carries
   UTM, and the output has no image without alt text.
6. **Alerts and status.** `alerts.ts` (ElasticEmail, one per kind per run), `GET /api/digest/status`,
   and the Dashboard banner.
   *Accept:* a forced 401 produces exactly one email and the banner; recovery clears both.
   *Built 2026-10-22 (`alerts.ts`, `status.ts`, `src/routes/digest.ts`, Dashboard banner; tests
   `digestAlerts`).* Every runner marker kind is emailed once per run to active ADMIN users via
   ElasticEmail; the dedupe lives in the marker itself (`emailClaim` taken by a conditional UPDATE,
   then `emailedAt`; a failed send waits 10 min, at most 3 tries). `advanceRun` calls the mailer after
   the state machine finishes (injectable `alerts` dep; a throw is swallowed). A `resolved` marker +
   one email follow when a run with a blocking alert (fatal, config_invalid, ambiguous_create,
   schedule_unconfirmed, retrying, build_failed, sanity_hold) reaches `sent`, only if a problem email
   went out. In preview mode (`DIGEST_SEND_LIVE` off) the routine 17:00 skip is neither emailed nor
   bannered. The banner decision is server-side (`digestAttention()`, table-tested); the SPA renders
   `attention`. Deviations: build_failed emails on the first failure (not the 3rd); "not approved by
   T" has no email yet (no runner marker) but the banner shows it from T; health/webhook checks wait
   for `health.ts`/task 8. Jest now blanks `ELASTICEMAIL_API_KEY` in `setup.ts`, so no test can mail
   real users.
7. **Digests screen and routes.** Preview at 3 widths, approve, hold, test send, Send now (ConfirmPush),
   Retry now, 14-day history.
   *Accept:* verified in a real browser at phone and desktop widths; audit rows written; a test send
   refuses a non-internal address.
8. **Webhooks.** Route, token, EmailEvent (hashed), EmailSuppression, dedupe, liveness check.
   *Accept:* replaying a payload is counted once; a wrong token gets 404; no address appears in the logs
   or in `EmailEvent`.
   *Built 2026-10-23 (migration `20261023063316_digest_webhooks`: `EmailEvent` + `EmailSuppression`, new
   tables only; `webhook.ts`, `webhookLiveness.ts`, `runAlerts.ts`, `stats.ts`, `src/routes/webhooks.ts`;
   tests `digestWebhook`).*
   - **Route.** `/api/webhooks` is mounted before the global `express.json`, because body-parser's parse
     error carries the raw body and the catch-all error handler logs it. **Only failed-token requests are
     rate-limited** (120/min per IP, then 429). With `trust proxy 1` the key may be a Cloudflare edge IP
     that Mailercloud shares, and a 429 counts as a failed delivery toward Mailercloud switching the
     webhook off. Valid-token requests have only a 20,000/min ceiling, which only a leaked token would hit.
     The token is checked before the body is read. A wrong, unset or short (<32 chars) token, or
     `DIGEST_WEBHOOKS_ENABLED` off, gets a JSON 404 that never echoes the path. The comparison hashes both
     sides with SHA-256 and uses `timingSafeEqual`. `MAILERCLOUD_WEBHOOK_TOKEN_PREVIOUS` (default empty)
     is also accepted during a rotation. Any Content-Type is accepted. A blank body counts as an empty
     payload and gets 200; a body that is not JSON, or is `null` or a scalar, gets 400 with nothing echoed.
     A storage failure gets 500, so Mailercloud retries rather than an opt-out being lost. The one log line
     per request has counts and types only.
   - **Dedupe key** = sha256(`mailercloud|TYPE|campaign id (or name)|emailHash`). It is built from *what*
     happened, never from timestamps or delivery ids, so a retry with a new delivery time still counts once.
     Campaign events key on the campaign alone. Events are stored in chunks of 1,000, one transaction per
     chunk with a constant two statements: `createManyAndReturn({skipDuplicates})` for the events, then
     one `INSERT … ON CONFLICT (email) DO UPDATE` for the suppressions, one row per address, in address
     order (no unique-violation race, no deadlock between concurrent deliveries). A body-limit-sized delivery (~2,400 realistic events in 256 KB) is
     stored in under a second locally. `MAX_EVENTS_PER_REQUEST` = 10,000 is above what 256 KB can carry
     in storable events (~7,900 of the smallest), so a delivery the body limit accepts is never rejected by
     count; over 256 KB gets 413. The
     suppression reason escalates SPAM > HARD_BOUNCE > UNSUBSCRIBE and is never downgraded; MANUAL is never
     rewritten (owner, 23 Oct 2026; §3). A new event moves `lastSeenAt`, a replay does not (a replay
     re-asserts the row and its reason, which is idempotent). Opened, clicked,
     soft-bounce and unknown types are acknowledged and not stored, and so are campaign events with no
     campaign. **Opt-outs with no readable address are made visible:** the log line carries
     `ignored_type= no_campaign= no_address=` plus a warning, the response has `noAddress`, and one
     `NO_ADDRESS` `EmailEvent` row per IST day per event name holds `{event, day, count}` (no address, no
     hash). `/api/digest/status` shows them as `webhook.lastNoAddressAt` / `noAddressCount`, with a
     `webhook_no_address` banner for 24 h. Task 11's fold should delete `NO_ADDRESS` rows without folding
     them. An address with a control character counts as no_address, and NUL is stripped from the other
     stored fields (QA, b958c06).
   - **PII.** `EmailEvent` holds `emailHash` only. `meta` = `{event, at?, campaignName? (only our
     TS-DIGEST- names), error? (campaign_error only, redacted, ≤200 chars)}`; bounce text is never kept.
     The test asserts on the raw `row_to_json` of the row and on every captured log line.
   - **campaign_sent / campaign_error do not move state** (a deviation from `sentVia = webhook`). A
     `campaign_sent` carries no reach counts, so marking SENT from it would hide a short send that the poll
     would call PARTIALLY_SENT. Instead, on a SCHEDULED variant that no step holds, the webhook only brings
     `nextAttemptAt` forward to now, and the runner's own `verifyStep` decides on the next tick. No provider
     call is ever made from a webhook. `sentVia` stays `status_poll`. The nudge has no effect until the
     scheduler tick is wired (it is still log-only).
   - **Liveness.** `checkWebhookLiveness(runId)` runs after every `advanceRun`. A variant SENT or
     PARTIALLY_SENT by poll ≥ 2 h ago, with no CAMPAIGN_SENT or CAMPAIGN_ERROR event for its `mcCampaignId`,
     raises a `webhook_silent` marker (once per run, through the single marker writer `recordRunAlert`;
     not a blocking kind), and task 6 emails it. `/api/digest/status` gains `config.webhooksEnabled` and
     `webhook {enabled, alive, lastEventAt}`, judged on the most recent such send in 14 days (null = nothing
     to judge). `digestAttention` shows `webhook_silent` last, even with no run today. The banner is derived
     from data, so it clears once a webhook arrives. Mailercloud's read endpoint `GET /v1/webhooks/detail/{id}`
     (`status` Active/1 vs 0) is noted for `health.ts`'s daily check; it is not called yet. **Caveat:** the
     scheduler is not wired, so in production the check runs only on Retry now / Send now until it is.
   - **Counts.** `digestSendStats()` (rolled + live; a constant three queries) fills the Digests history
     unsubscribes, **bounces** (new column) and complaints. **Null vs 0:** a send has counts only when
     there is proof the webhook was receiving when it went out: a `campaign_sent`/`campaign_error` event for
     that campaign (by `sendId` or `mcCampaignId`), or folded `rolled* > 0`. Otherwise "—", and always
     "—" while `DIGEST_WEBHOOKS_ENABLED` is off. An env flag has no history, and "any event after the send"
     would wrongly cover sends made before the webhook was registered; a reader event alone is not proof
     either. **Task 11 (built):** the fold stamps `DigestSend.webhookProofAt` before it deletes old
     campaign events, and that stamp is the proof from then on; folded counts alone no longer are.
   - **Re-subscribe (decided 23 Oct 2026, built with the CMS Feed 1 task):** an explicit opt-in dated after
     the suppression's `lastSeenAt` lifts UNSUBSCRIBE, HARD_BOUNCE and SPAM alike; stale consent state lifts
     nothing; MANUAL is never lifted automatically (§3). **For that task:** a provider replay of an old
     opt-out after a lift would re-create the row (the event's dedupe key already exists, but the
     suppression upsert still runs); the lift must leave a marker the upsert respects, or replays must skip
     the suppression when the event row was a duplicate.
   - **UNVERIFIED — confirm on the first live webhook** (Mailercloud documents the campaign event names but
     not the request body; the guesses live only in `PAYLOAD_FIELDS`/`TYPE_MAP` in `webhook.ts`):
     1. the body is JSON, one event per POST: an object, possibly an array, or `{events|data|payload: […]}`;
     2. the type field is `event` (else `event_type`, `eventType`, `type`, `event_name`, `trigger`,
        `webhook_event`), and the values are the documented names;
     3. the address is `email` (else `contact_email`, `email_address`, `emailAddress`, `subscriber_email`,
        `recipient`), possibly nested under `data`, `payload`, `contact`, `subscriber` or `details`;
     4. the campaign is `campaign_id` (else `campaignId`, `campaign_uid`, `campaign_key`, `campaign`, or
        `campaign.{id,name}`); **it must equal the id `POST /v2/campaign/save` returned**, or `sendId`
        linking and liveness fail (a silent webhook would then be reported even when it is alive);
     5. the event time is `ts_event`, `date_event`, `event_time`, `timestamp`, `event_date`, `created_at` or
        `date` (meta only), and the error text is `description`, `reason`, `error`, `error_message` or
        `message`;
     6. Mailercloud's own test ping is accepted (blank or unknown → 200);
     7. the webhook is account-wide, so events from other campaigns (hand-made digest, promotions) arrive
        too. Their suppressions are stored (an opt-out is account-level) with `sendId` null. **Register only
        unsubscribe, hard_bounce, spam, campaign_sent and campaign_error**, never opened or clicked: those
        would be hundreds of thousands of POSTs.
9. **Ads.** Model, image upload and the `/email-assets` route, `pickAds` with defaults and the
   SUBSCRIPTION guard, the Ads screen, and slot coverage.
   *Accept:* Premium never receives a SUBSCRIPTION ad (both directions); an unfillable slot fails the
   build closed; an off-allowlist link is rejected.
   *Built 2026-10-23 (migration `20261023084545_digest_ads`: `DigestAd`, `DigestAdImage`,
   `DigestAdPlacement`, new tables only; `ads.ts`, `adRules.ts`, `adImages.ts`, `content.ts`,
   `src/routes/digestAds.ts`, `admin/src/views/Ads.vue`; tests `digestAds`).*
   - **Deviations from §3.** `DigestAd` gains `portal` (default `taxscan`; the pool is per portal like
     `DigestRun`, which also isolates test pools) and `createdAt`; `DigestAdImage` gains `size`;
     `DigestAdPlacement` has FKs to the send (cascade) and the ad (restrict; ads are archived, never
     deleted) and a unique `(sendId, slot)`.
   - **`pickAds`** (`ads.ts`) is the single rule. Eligible = ACTIVE, `startsAt ≤ build instant < endsAt`,
     audience match, slot allowed (empty = any), link passes `isAllowedDigestUrl` (an off-allowlist link
     saved before an allowlist change is **dropped** here), image row present, not already in this email.
     Order: topic match against the first 3 MAIN stories' category, then priority (0–100), then least
     recently placed (never placed first), then id. Nothing eligible → the slot's default (same filters,
     including the date window: an expired offer never comes back as a default). Slots are filled
     most-constrained first so an any-slot ad does not starve a single-slot one; if that greedy pick
     would strand a slot, a small search tries the other choices, so a pool that can fill every slot
     is never refused because of rank order (QA, 23 Oct 2026). **No ad appears twice in
     one email**, defaults included, so each audience needs ≥ 3 distinct ads (or defaults) to cover a
     12-story digest.
   - **SUBSCRIPTION guard, three times:** `pickAds` (`whyIneligible` → `subscription_guard`), the renderer
     (`RenderError('ad_not_allowed')`), and the runner at freeze (`assertPlacementsAtFreeze` re-reads the
     ad rows, so an ad edited after the pick, or a custom `buildContent`, is still refused). Saving
     SUBSCRIPTION + PREMIUM_ONLY is rejected as a contradiction.
   - **Slots drawn:** slot 1 after story 4, slot 2 after story 9 (only in digests with ≥ 9 stories), slot 3
     above the footer. Only drawn slots are picked and recorded; the coverage check tests all three.
   - **Unfillable slot = `config_invalid`, recoverable the same day** (superseded for the one-audience case
     by the follow-ups below). `AdSlotError` from either variant
     (both are attempted, so one alert names every slot) leaves the run `BUILD_FAILED`: nothing frozen,
     nothing created, `config_invalid` alert with `source: 'ads'` (its own email copy and an
     `ads_unfillable` banner pointing at Ads). The next tick or Retry now builds once the Ads screen is
     fixed; at the cut-off the run is SKIPPED `config_invalid`. (The env-config `config_invalid` stays
     terminal, as before.)
   - **Freeze:** placements are written as `DigestAdPlacement` (`utmContent = ad-<id>-slot<N>`) in the
     same transaction as the sends. Ad links carry `withUtm(…, {content: ad-<id>-slot<N>})` in HTML and
     text. Ad markup counts toward the 90 KB budget (the 12-story worst case + 3 maximal ads measured
     under it). Distinct image bytes over `DIGEST_MAX_IMAGE_KB` log a warning (never refuse: 3 × 150 KB
     cannot exceed 600 KB today). `GET /runs/:id` lists each variant's ads.
   - **Images:** type from magic bytes (JPEG/PNG only); a Content-Type or `X-Filename` extension that
     disagrees is refused (`type_mismatch`); width from the PNG IHDR / JPEG SOFn header ≤ 1200 px; ≤ 150 KB;
     id = sha256, identical uploads dedupe. `express.raw({limit: '200kb'})` on `POST /ad-images` only (over
     it → 413 with our words). `GET /email-assets/:file` accepts only `^[a-f0-9]{64}\.(jpg|png)$` whose
     extension matches the stored type (else 404 before any lookup — no traversal), `Cache-Control: public,
     max-age=31536000, immutable`, CORP cross-origin, nosniff, a sandbox CSP, ETag/304; a 32-entry
     in-process cache (immutable by id). Not resized.
   - **Routes** (`/api/digest/ads`, `/ads/coverage`, `/ads/:id`, `/ads/:id/archive` with `confirm`,
     `/ad-images`): `requireBearerOrUser(['ADMIN'])`, publisher 403. Every create/update/archive writes
     `DIGEST_AD_SAVED` / `DIGEST_AD_ARCHIVED` with the link **host** only (and the changed field names).
     A link with `utm_` parameters is rejected (the digest adds its own). Activity renders both actions.
   - **Ads screen** (`/ads`, ADMIN nav entry): coverage check drawn as each audience's email skeleton with
     the slots where readers meet them, filled with the ad the next build (next 06:30 IST, ads as they are
     now) would place or marked empty with the reason; list (`table.stack`), editor with image upload,
     archive behind ConfirmPush. Verified in headless Chromium at 1280 px and 390 px.
   - **Backup:** `DigestAd` / `DigestAdImage` (with `DigestTemplate`, `EmailSuppression`) join `backup.ts`
     in **task 11**, as §13 says; not in this task.
   - **Follow-ups (owner approved 2026-10-23; migration `20261023094458_digest_build_retry_and_pending_variant`,
     new columns on the digest tables only):**
     - **Per-audience ad failure.** An unfillable slot now fails only its own audience. The run still
       freezes (stories + the complete audience's content, which goes out as normal); the broken variant
       is written `FAILED` with `contentPendingAt` set, `lastError "ads_unfillable: Slot 3 — Premium: …"`, no
       html and therefore no draft. Every door (cron on the retry policy, Retry now at once) renders it
       from the FROZEN DigestItem rows with the ads as they are then, applies the freeze guard, and stores
       html + placements in one transaction fenced on "still pending"; it then goes through the normal
       create → schedule gates (one per audience per day and the write-ahead markers are untouched). Still
       pending at the cut-off → `SKIPPED`, run `skipReason config_invalid` (as an unfillable run ends).
       Both audiences broken → `BUILD_FAILED` exactly as before. A freeze-guard refusal (`AdSlotError` at
       freeze) is per audience too. Chosen over "SKIPPED `ads_unfillable`" because the variant row model
       carries it safely: the frozen stories are already the content, and no provider call is possible
       without html. ~~Note: in approval mode the run's approval covers a variant rendered later.~~
       **Superseded 23 Oct 2026:** it needs its own approval (task 10 owner decisions below).
     - Retry now while the variant is still unfillable and nothing else can progress is **refused** with
       the audience and slot. The alert (`config_invalid`, `source: 'ads'`, `audience`, `audiences`) and
       the banner (`ads_unfillable`) name the audience and slot; a Free-sent + Premium-skipped day shows
       `variant_skipped` ("Only the Free digest went out today; the Premium digest was skipped because an
       ad slot could not be filled before the cut-off"). `digestRunState()` needed no new combination:
       SENT + waiting-for-ads FAILED is `failed`, SENT + SKIPPED is `partially_sent`; the banner words them.
       The preview of a pending variant answers 409 "Not built yet" (not 410 "expired").
     - **Build retries with backoff.** A failed build (ads or any other error) records `buildAttempts`,
       `buildFirstFailureAt`, `buildNextAttemptAt` and retries on `retryPolicy.ts` (+1, +5, +15, then +75,
       +135 … min from the first failure; past the last slot the wait runs to the cut-off). The cron waits;
       Retry now does not. The cut-off is unchanged.
     - **Current cause (QA L5).** `DigestRun.buildFailure` (`ads_unfillable` | `build_error`) + `buildError`
       hold the CURRENT reason; the cut-off reason and the banner read them, never the once-per-run alert
       markers. Ads fixed then a DB blip → `build_failed`, not `config_invalid`.
     - Ad links are **https only** (`isAllowedAdUrl`): rejected at save, dropped at pick (`link_not_https`),
       refused at render. Articles and push's shared allowlist are unchanged.
     - Ad images: height ≤ **2 × width** (`too_tall_for_width`), on top of the existing limits.
     - `imageWeight` counts only drawn slots (QA L7). Ads screen copy: each audience needs three different
       ads (or defaults); the "Default for its slots" checkbox now sits inside its pill (QA L9).
   - **Admin guide** (owed with the other digest screens): Ads screen walkthrough; the coverage check and
     what "the build will stop" means; slot positions (slot 2 only on long digests); ≥ 3 distinct ads or
     defaults per audience; no SUBSCRIPTION ad to Premium (and why "Free only (never Premium)" appears);
     image rules (JPEG/PNG, ≤ 1200 px, ≤ 150 KB, put the offer in the headline); allowlisted links, no
     utm_; dates for offers; priority and rotation; topics; archive is final.
10. **Templates.** Model with the partial unique index, compile at save (MJML if approved), validation
    checklist, scheduled overrides (`resolveTemplate(audience, at)`, the single definition), revert, the
    Templates screen.
    *Accept:* a second ACTIVE template per audience is rejected by the DB; an override wins inside its
    window and lapses after it; activation is blocked while validation fails.
    *Built 2026-10-23 (migration `20261023100821_digest_templates`: `DigestTemplate`, new table only, raw SQL
    partial unique index `one_active_template_per_audience` ON (portal, audience) WHERE status = 'ACTIVE' plus CHECK
    constraints on status, format, the override window and compiled html for ACTIVE/SCHEDULED; create-only, no
    `lock_timeout` (no existing table touched). `templates.ts`, `src/routes/digestTemplates.ts`,
    `admin/src/views/Templates.vue`, `components/EmailPreviewFrame.vue`; tests `digestTemplates`).*
    - **MJML: NOT added in this task — and not adopted for now (owner, 23 Oct 2026): templates are plain email
      HTML; the seam below stays.** `mjml@5.4.1` would add 234 packages (~57 MB, package-lock 637 → ~871
      entries, no install scripts) and needs Node ≥ 20.18 (cheerio/undici; cssnano declares ^22.11 || ^24.11): it
      crashes on load under the Node 18 that this Mac's shell runs jest with. `mjml@4.15.3` (167 packages) runs on
      Node 18 but carries the unfixable html-minifier ReDoS advisory. Stopped and reported per the brief. The seam is
      in place: `format` HTML | MJML, `compileTemplate()` lazily `require`s `mjml` at SAVE time only; without it an
      MJML template fails to compile with a readable message ("MJML is not available in this build: templates are plain email HTML…"), which
      blocks activation (fail safe; tested with injected compilers, including an MJML error). Adding it later =
      `npm i mjml@5.4.1` + nothing else. **Railway branch build verification still required before this ships**
      (owner's condition for MJML).
    - **`resolveTemplate(audience, at)` is the single definition** (`content.ts` calls it at the build instant):
      a SCHEDULED override with startsAt ≤ at < endsAt → else the ACTIVE template → else the **built-in template**
      (`BUILTIN_TEMPLATE_HTML`, the v0 layout re-expressed with placeholders). So nothing changes until an admin
      activates a template, and "New template" starts from a copy of the built-in one. The template id is frozen on
      `DigestSend.templateId` (null = built-in). The renderer always fills a template: the built-in path and a
      custom one are the same code.
    - **Built-in look (owner, 23 Oct 2026):** close to today's hand-made digest — a #3b3543 header banner picture
      (`public/email/taxscan-header-1800x220.png`, 2 Nov: the white logo centred; the "Daily Digest · date" line sits below it
      on white) — **in dark mode the apps recolour the buttons and text together; we no longer pin the button or header colours
      (2 Nov 2026, owner)**. Logo files (220 px, alt "Taxscan", `public/email/taxscan-logo-white-440.png`, still used by sent mail)
      served at `/email/…` with CORP cross-origin and a one-year immutable cache; a changed asset needs a new file
      name), Arial throughout, headlines #111111 not underlined, body #333333, links #1376c8, square yellow
      (#FEE620) buttons with bold dark text and an Outlook VML fallback for "Read more" and ad CTAs. The worst case
      stays ~48 KB of the 90 KB budget. Without an asset host (unit renders) the header shows a TAXSCAN wordmark.
    - **Placeholders** (`TEMPLATE_PLACEHOLDERS`): required exactly once — `{{preheader}}`, `{{stories}}` (with ad
      slots 1–2), `{{icymi}}`, `{{ad_slot_3}}`, `{{footer}}`; optional `{{subject}}`, `{{date}}`, `{{home_url}}`,
      `{{logo}}`, `{{premium_badge}}`, `{{audience}}`. Row placeholders expand to `<tr>` and must sit directly in a
      table. Filled in ONE pass (a headline containing "{{footer}}" stays text). The footer markup is always the
      renderer's own. A template's own allowlisted links get `utm_content=template`; at send time an off-allowlist
      link or a non-https/off-host image is a refusal (fail closed).
    - **Deviations from §3:** `portal` (like ads), `format`, `compileError`, `validatedAt`, `activatedAt`,
      `archivedAt`, `updatedByUserId` added; `layout`, `subjectPattern`, `preheaderPattern` dropped — slot
      positions stay in code (`AD_SLOTS`, the picker depends on them) and subject/preheader stay the renderer's
      rules (defects #4/#7 enforced in code). One ACTIVE per (portal, audience) — per audience for the one portal.
    - **Checklist** (`validateTemplate`, pure; stored at save, re-run at activate/schedule/revert because config such
      as the allowlist may change): compiles; required placeholders exactly once, no unknown ones, rows inside a
      table, preheader in body; footer visible (not in a comment / Outlook-only block / hidden element / head, not
      hidden by a `<style>` rule that could match it — hiding your own class is fine) with the postal address and
      unsubscribe tag in the rendered email; no scripts, forms/controls, iframes, objects, `<link>`, `@import`,
      `<svg>`, `on…=` or `javascript:`; every href passes the digest URL check and every image is https on the
      allowlist or the asset host; every image has alt text; the worst-case fixture (DIGEST_MAX_ITEMS stories, the
      last DIGEST_ROLLFORWARD_ITEMS as ICYMI, 3 maximal ads) under DIGEST_MAX_HTML_KB with a warning band from
      DIGEST_HTML_WARN_KB; Premium only: no link to a subscribe/pricing/plans/membership/join page and no
      "Subscribe now"-type text (heuristic).
    - **Lifecycle:** DRAFT (only drafts are edited; Copy makes a new draft) → Activate (confirm; the displaced
      ACTIVE → ARCHIVED and is remembered in `replacesId`) or Schedule [from, until) (no overlap with another
      override, not in the past). Archive: DRAFT/SCHEDULED only (final). **Revert** (per audience, confirm): the
      ACTIVE one → DRAFT, the one it replaced → ACTIVE after passing the checklist again (else refused); with
      nothing to go back to, the built-in template.
    - **Routes** (`/api/digest/templates…`, ADMIN session or bearer; publisher 403): list (+ in use now, revert
      target, placeholders, built-in source), get, create, update, validate, preview (`?data=recent|worst`;
      latest frozen stories + today's ad picks, else the fixture / sample ads), built-in preview, activate,
      schedule, archive, revert. Previews carry the same sandbox `PREVIEW_CSP` and are shown only in `sandbox=""`
      iframes. The templates path has its own 600 KB JSON limit (source ≤ 150,000 characters); everything else
      keeps 64 KB. Audit: `DIGEST_TEMPLATE_SAVED` (created/changed fields, checks), `_ACTIVATED` (mode
      active|scheduled, replaced name), `_ARCHIVED`, `_REVERTED` — name, audience, status, format, source length,
      window, failed check ids; never the source or html. Activity renders all four. Test send for templates is
      not built (there is no `testSend.ts` yet; a template is test-sent through a Digests run).
    - **Templates screen** (`/templates`, ADMIN nav entry): in use now per audience + Revert; list (`table.stack`);
      editor with the checklist beside the source — the Activate button stays disabled while any check fails or
      there are unsaved changes; size meter with the warning tick; preview at 375/768/1024 through the shared
      `EmailPreviewFrame` (Digests now uses the same component). Verified in headless Chromium at 1280 and 390 px.
    - **Backup:** `DigestTemplate` is listed for `backup.ts` in §3 and joins it in task 11 (with DigestAd,
      DigestAdImage, EmailSuppression).
    - **Owner decisions of 23 Oct 2026 — built** (migration `20261023…_digest_variant_approval_and_template_fallback`:
      five nullable/defaulted columns on `DigestSend` only; tests `digestOwnerDecisions`, plus `httpErrors`):
      - **Built-in fallback** (`content.ts`). When a CUSTOM template's render throws, the same items, ads and
        config are rendered with the built-in template. If that succeeds the failure was the template's: the
        variant is frozen with `templateId` null, `templateFallbackFromId` + `templateFallbackReason` (the
        RenderError in plain words, redacted), and the runner raises `template_fallback` (once per run; detail
        names every audience and template that fell back at that build; a later pending render raises it if not
        raised yet). If the built-in render also refuses, its refusal is thrown as before (an off-allowlist story,
        a SUBSCRIPTION ad, no postal address, over the size limit even when built-in). Ads are picked BEFORE the
        render, so `AdSlotError` never reaches the fallback; DB errors in `resolveTemplate` are outside it. The
        built-in render runs every renderer guard. Banner `template_fallback` (lowest run priority) reads the
        variant row, so it stays up for the day; the Digests screen notes "Uses the built-in template".
      - **Own approval for a later-rendered variant** (`runner.ts`, `routes/digest.ts`, `screen.ts`).
        `renderPendingStep` stores the html with `ownApprovalRequired = true` and `approvedAt` null in the same
        fenced write. In approval mode (`DIGEST_APPROVAL_REQUIRED`, or the sanity hold) such a variant is
        scheduled only once `DigestSend.approvedAt` is set (`awaiting_variant_approval`), whatever the run's
        approval says. `POST /runs/:id/approve` takes `{audiences: [...]}` — the SPA sends the variants it showed
        built and waiting — and, in one transaction, approves the run if it was PENDING/HELD and stamps
        `approvedAt`/`approvedByUserId` only on listed later-rendered variants that have content at that instant.
        So an approval pressed before or during the render never counts for it (both races tested). Audit
        `DIGEST_APPROVED` carries `audiences` (and `scope: 'variant'` when the run was already approved). Approve
        stays on offer for such a variant even after the other one went out; the banner says
        `awaiting_approval` for it. At the cut-off it is SKIPPED `not_approved`. Non-approval mode: unchanged.
      - **Merge tags.** `esc()` encodes `{`/`}` as `&#123;`/`&#125;` in every reader value in the HTML; the
        subject, preheader and plain-text part split doubled braces (`defuseMergeTags`: "{{" → "{ {"); text URLs
        get `%7B`/`%7D`. (The renderer's own `{{unsubscribe_link}}` was removed 30 Oct 2026: Mailercloud does not expand it and adds its own footer.) Mailercloud
        documents no other merge-tag syntax (checked 23 Oct 2026), so `[…]`/`%…%` are left alone.
      - **Templates JSON parsed after auth.** `/api/digest/templates*` runs the ADMIN check before its 600 KB
        parser: anonymous → 401 with nothing parsed.
      - **Error logs.** `safeErrorLog` never logs a Prisma error's message (it quotes query arguments): name,
        code, `meta.target`, `meta.modelName`, stack frames. Other messages and stacks pass the shared redactor
        (`src/lib/redact.ts`, also used by `redactError`). The cron catch-blocks of `reportScheduler`,
        `reconciler` (+ retention), `backup`, `pacer`, `auditRetention` and `eventRetention` log through it,
        same prefixes; `[report] email failed` no longer logs the recipient address. **23 Oct 2026 (QA list):** the rest
        follow, prefixes unchanged — `[sweeper] executeCampaign threw`, `[send] event write failed mid-send` (logging
        only; the live send path's behaviour is untouched), the four `[rss]` catches in `poller.ts`, `[ga-reads]`,
        `[surfaces]`, `[reads-report]` and `[metrics]`. Test `safeErrorLogSites`: a Prisma-like error quoting an
        address through each reachable path logs the code but no address, and a source scan fails on any new bare
        `err` / `e` / `error` argument to `console.*` in `src/` (operator CLI scripts in `scripts/` print messages
        to the operator's terminal and are not scanned).
11. **Retention and backup.** Nightly fold of EmailEvent into `rolled*` plus `digestSendStats()`, html
    nulled after 30 days, and the new tables added to `backup.ts`.
    *Accept:* counts are identical before and after the fold, and a backup and restore rehearsal
    includes EmailSuppression.
    *Built 2026-10-23 (migration `…_digest_retention`: `DigestSend.webhookProofAt`, `htmlPurgedAt`, new nullable
    columns only; `src/sweepers/digestRetention.ts`, `scripts/digest-retention-run.ts` (`npm run digest-retention`),
    `backup.ts` + `scripts/restore-backup.ts` (format v2); tests `digestRetention`; docs `docs/DIGEST_RETENTION.md`,
    `docs/BACKUPS.md` drill 3).*
    - **Fold** (flag `DIGEST_RETENTION_ENABLED`, default off; 03:45 IST): `EmailEvent` older than 90 days, oldest
      first, batches of 1,000, each one `$transaction` with `{timeout: 60_000}`. UNSUBSCRIBE / HARD_BOUNCE / SPAM with
      a `sendId` → `rolledUnsub/Bounce/Spam` += n; CAMPAIGN_SENT / CAMPAIGN_ERROR → `webhookProofAt` stamped on the
      sends they prove (by `sendId` or `mcCampaignId`, the stats rule) first; NO_ADDRESS, account-wide events
      (`sendId` null) and any other type are deleted unfolded. `EmailSuppression` is never touched.
    - **Stats** (`digestSendStats`, still the single implementation): covered = a live proof event OR
      `webhookProofAt`. *Changed:* folded counts > 0 are no longer proof, so the fold cannot turn a "—" into a
      number; a missing map entry still means unknown, never 0. Parity before/after is `toEqual`.
    - **html**: `html`/`text` nulled when the run's IST date is older than 30 days (`htmlPurgedAt` stamped). Preview
      410 and the screen say "No longer stored: a digest email is kept for 30 days. Its stories, ads and counts are
      kept." `DigestItem` and placements are kept.
    - **Backup v2**: `EmailSuppression`, `DigestTemplate`, `DigestAdImage` (bytes as `{"$base64"}`, ≤ 150 KB each —
      included: a few MB for a few dozen creatives, and a restore can still draw every ad), `DigestAd`, `DigestRun`,
      `DigestSend`, `DigestItem`, `DigestAdPlacement`, `EmailEvent`, in FK order. The run ledger is included for
      history, the campaign ids and `DigestItem`'s 90-day dedupe. ~~It is the one-per-day rule after a restore~~
      **Corrected 23 Oct 2026 (QA O1):** the 02:20 backup never holds today's run (built 06:30), so the ledger cannot
      stop a same-day second digest; the provider lookup below does. Restore upserts on natural keys
      (suppression email, event dedupeKey) else id; Json nulls as `DbNull`; failures logged without values.
    - **Rehearsal** (local, no R2): dev → `backup:now --out` → empty `taxscan_push_restore_test` → `migrate deploy`
      → `restore --yes`: all 13 tables identical by count and per-row md5, second restore idempotent; scratch DB
      dropped.
    - Not built: a run row for the sweeper (like the push event sweeper, a failed night is log-only).
    - **Restore-safe campaign names (owner approved 23 Oct 2026, QA O1).** A database restored mid-day has no run for
      today, so `ensureRun` makes a fresh one with null markers; with the old `TS-DIGEST-<date>-<AUDIENCE>-<runId>`
      name `findCampaignByName` could not see the campaign already sent. Now:
      - Names are `TS-DIGEST-<yyyy-mm-dd>-<AUDIENCE>`, plus `<portal>-` after the prefix for any portal but taxscan
        (`digestProviderCampaignName` in `runner.ts`, the single definition; unique per portal + date + audience,
        so the `mcCampaignName` unique constraint holds). Old stored names still link (the webhook matches the
        stored name; the `TS-DIGEST-` prefix is unchanged).
      - **The runner always asks the provider before the first create** of a variant when the sender has a lookup
        (Mailercloud does): one list call per audience per day. Chosen over "only after an ambiguous reply" because
        our write-ahead marker proves only that THIS database never created the variant; the provider is the only
        record that survives a restore. A failed lookup creates nothing (retry policy). A sender without a lookup
        creates as before.
      - A found campaign is **adopted** (`adoptExisting`) and its status, read at once, decides: SCHEDULED / SENDING /
        SENT / PARTIALLY_SENT → SCHEDULED and verified immediately (SENT is final), `schedule()` never called;
        FAILED → `markProviderFailed` (terminal; PARTIALLY_SENT when reach > 0); DRAFT or status unreadable →
        CREATED with `scheduleAttemptedAt` set, so the schedule step asks `status()` again right before it would
        schedule, and the cut-off sweep asks before skipping. An adopted campaign that was ahead of us raises
        `adopted_existing` (email; not blocking). A restored day's DigestItem rows are today's fresh selection, which
        may differ from what the adopted campaign carried.
      - Residual risk, covered by the after-restore runbook step in `docs/BACKUPS.md` (keep `DIGEST_ENABLED` /
        `DIGEST_SEND_LIVE` off until Mailercloud is checked): the list search including drafts is unverified, and a
        campaign duplicated or renamed by hand in Mailercloud cannot be found by name.
      - Tests `digestRestoreAdopt` (restore end to end, SENT / SCHEDULED / SENDING / DRAFT / FAILED, status
        unreadable, one audience present, yesterday's name, no campaign → normal create, failed lookup, old and new
        names linking through the webhook).
12. **Documentation and pilot runbook.** Guide section, flag table, the Mailercloud checks in §12.14 as
    a checklist, and the stage 1–4 runbook. Updating `CLAUDE.md`/`NEXT_STEP.md` is the owner's call.
    *Accept:* the owner signs off on the runbook before stage 2.
    *Built 2026-10-23 (docs only; no code, schema or flag change):*
    - **Admin guide v2.0** (`docs/Taxscan-Push-Admin-Guide.html` → `npm run build:guide` → `.pdf`, 21 pages, was 18).
      New §9 "The email digest — the Digests screen" (day plan 06:30 / 07:30 / 17:00 and the night rule; the screen;
      Approve / Hold / Send now / Retry now / Test send to me; who can do what; build retries +1/+5/+15 then hourly; a
      later-built version needs its own Approve; "No longer stored" after 30 days; the amber notices with what to do;
      "don't touch TS-DIGEST- campaigns"; the history columns, the five webhook events, "—" until campaign_sent proof,
      the re-subscribe and suppression rules; Activity) and §10 "Digest ads and templates (Admins)" (coverage check;
      slots 1/2/3 and their positions, slot 2 only with ≥ 9 stories; three different ads per version; no subscription ad
      for Premium and "Free only (never Premium)"; image rules; https + allowlist + no `utm_`; dates, priority, rotation,
      topics, defaults; archive is final; an unfillable slot holds back only that version; the Templates screen,
      placeholders and which are required, every checklist rule with its fix, Draft → Activate / Schedule / Archive and
      Revert, the built-in look and fallback, logo files never overwritten). Quick reference → §11, FAQ → §12, with two
      digest FAQs; role table, screens table and daily checklist mention Digests; the phone FAQ says the menu folds into
      ☰ below ~1200 px (matching the code; CLAUDE.md still says ≤1024 px). Flags are not in the guide (it carries none);
      they live in §5 and the runbook.
    - **Layout found on reading the PDF, fixed:** three near-empty pages from callouts and short tails pushed by forced
      page breaks in the new sections (now flowing sections); a near-empty page in §6 from one pushed callout (two short
      callouts merged); the quick reference's last row alone on a page — **already so in v1.9** (now `table.compact`,
      one page); `{{placeholder}}` "required" pills wrapping (wider column). Global print rules added: `h3` never ends a
      page, a table row never splits.
    - **§5 flag table completed**: every digest variable with default, effect and who sets it, plus the push variables
      the digest depends on (quiet hours, allowlist, ElasticEmail, `ADMIN_TOKEN`, `E2E_MOCK_SENDER`).
    - **`docs/DIGEST_PILOT_RUNBOOK.md`**: owner sign-off line; §0 what is NOT built and blocks stage 1 (the scheduler
      tick — `scheduler.ts` is still the task-1 skeleton, so no run is ever created — `health.ts`, the complaint-rate
      hold, the "not approved by T" email); prerequisites in order (deploy + backup + the nine migrations + boot marker,
      settings, secrets, ads, webhook: flag first, then register the five events); the Mailercloud checks as a tick list
      (merge tag, draft search, status names, reach fields, quota codes, webhook fields, one-click headers, plus the §12
      extras), each with how to check and what to do if wrong; stages 1–4 with what is on, who receives it, how long,
      go/no-go numbers (complaints < 0.1% from §10; unsubscribes < 0.5% and hard bounces < 2% marked as proposals for the
      owner), rollback flag and who signs off; the night rule, one-a-day, the after-restore step and the unverified list.
13. **Scheduler tick, health checks, holds and the editor emails.** *Built 2026-10-23 (migration
    `20261023150000_digest_scheduler_health`: `DigestRun.complaintCheck`, `webhookCheckedAt`, `webhookActive`,
    `DigestSend.adoptedDraftAt` — new nullable columns on the digest tables only; `scheduler.ts`, `health.ts`,
    `holds.ts`, `lookup.ts`, `scripts/digest-lookup.ts` (`npm run digest:lookup`); tests `digestTick`, `digestLookup`).*
    - **The tick** (`digestTick`, node-cron `* * * * *` Asia/Kolkata, single-flight like the pacer). Per portal: sweep
      any earlier day (≤ 7) still open (`advanceRun` on a past day only ever sweeps — never sent late); then today along
      §5: before T−75 nothing; from T−75 `ensureRun` + the complaint check (once) + `runHealthChecks`; from T−60
      `advanceRun(run, 'cron')` every minute (the runner's gates decide everything: build backoff, the pending-variant
      render, approval, quiet hours on a fresh clock, verification polls, the cut-off sweep from 17:00). A day first seen
      after its cut-off is not created. Before the build, alerts raised at T−75 are mailed by the tick itself. The
      runner's step lines go to a collector (`AdvanceDeps.log`); the tick prints **one** line when the run's state
      signature changes (build, approval, skip reason, health, webhook status, each variant's state/attempts/error kind/
      id/approval), never on an idle minute. Cross-process safety is the runner's (claims, stale takeover after 10 min,
      write-ahead markers); tests cover two tickers at once, a restart mid-create and mid-schedule.
    - **Deviation:** the run row is created at T−75, not T−60, so the 06:15 health check has a run to record on and to
      alert through. Nothing is built before T−60 (the tick gates it; the screen shows "No digest has been built today
      yet" for a run with no variants).
    - **`health.ts`:** slots T−75 / T−15, hourly while FATAL is open (the last check failed FATAL, or a variant is FAILED
      with a non-terminal FATAL error); never at/after the cut-off; one check covers missed slots after a restart; claimed
      on `healthCheckedAt` (two replicas → one call). Result on `healthOk` / `healthError` ("KIND: redacted"). Failure →
      `health_failed` (email + banner). Pass → banner clears; `health_recovered` email only if the failure was emailed
      (the `resolved` rule, generalised as `addRecoveryMarker`); with a FATAL-failed variant open, `advanceRun(run,
      'health')` before the cut-off — the runner resumes FATAL only, never a provider-FAILED (terminal) campaign. The
      daily webhook read uses `GET /v1/webhooks/detail/{id}` (in the HTTP fake; the reply shape is UNVERIFIED — `status`
      Active/1 vs Inactive/0/Disabled, anything else throws and is retried at the next slot).
    - **Complaint hold** (`holds.ts` is now the one "who must approve" rule for runner, screen and banner): judged once
      when the run opens, per version of the most recent earlier run that went out (≤ 7 days), rate = complaints
      (`digestSendStats`, rolled + live) ÷ `reached`. Above `DIGEST_COMPLAINT_HOLD_PCT` (0.3, strictly above) → run
      approval PENDING, gate `complaint_hold`, cut-off reason `complaint_hold_expired`, alert `complaint_hold` naming the
      rate. **Unknown is not 0 and never holds** (no webhook proof, webhooks off, or no delivered count): holding on
      missing data would stop every digest whenever the webhook is down. It is shown instead: `complaint_rate_unknown`,
      the lowest banner, only while sending is live; with no proof for a send polled SENT ≥ 2 h ago the higher
      `webhook_silent` banner shows first (the cause).
    - **Editor emails** (`ready_for_approval` at the build when approval is needed, worded "ready to review" in preview
      mode; `not_approved_yet` from T+60 to the cut-off, live mode only, while the run's approval is PENDING or a version
      waits for its own; a HELD run is not nagged): once per run each, to active ADMIN + PUBLISHER users, with a link to
      `<APP_BASE_URL or DIGEST_ASSET_BASE_URL>/admin/digests`. The design never keeps internal emails out of quiet hours
      (its 06:30 row is inside them), so they are not held for 07:00.
    - **Retry now in preview mode** (owner decision): the route no longer refuses it with `send_live_off` (Send now
      still is); the runner resumes the variant up to the draft and stops at `preview_only`. The screen enables Retry
      now in preview mode and says so in its confirm text; audit rows carry `previewOnly: true`.
    - **Adopted drafts (owner decision A):** a lookup that finds today's campaign as a DRAFT (or whose status cannot be
      read) adopts it with `adoptedDraftAt` + `ownApprovalRequired`: never scheduled until a person approves that
      version, **in every mode**, and `adopted_existing` is raised for it too ("the Mailercloud draft may hold content
      from before the restore"). Chosen as the simplest safe rule: neither the lookup nor the status read can show the
      draft's content, so nothing can confirm it matches our frozen html. It also covers a crash between a create and
      its persist (the draft is then ours, but unprovably so). The banner `adopted_draft` asks to check it in
      Mailercloud — delete it there (a fresh one is made at the next check) or approve.
      **Narrowed by the owner, 23 Oct 2026:** the old rule also caught ordinary lost create replies (a timeout, a 2xx
      with no id, a 5xx that went through), so in auto mode one Mailercloud timeout held that version until someone
      approved it, with misleading "before a restore" wording. Now the extra approval + `adopted_existing` apply only
      when no create of THIS database predates the attempt (`adoptExisting(…, ownCreateMarker)`, set from the
      `createSentAt` stamp on the row read after the claim — see *Create-sent stamp* below): a restore (no run for today) or a campaign made by hand
      under our name. With our marker, a found DRAFT — or an unreadable status — is our own create: adopted, CREATED
      with `scheduleAttemptedAt`, so the schedule step reads the status again before it would schedule; the run's
      normal approval rules apply. The "ahead" states (SCHEDULED / SENDING / SENT / FAILED) raise `adopted_existing`
      in both cases, as before. Wording: "Mailercloud already had today's campaign, which this system did not create
      (e.g. after a database restore or a hand-made campaign) — check it before approving." Tests: `digestTickQa`
      (both directions, unreadable status in both branches), `digestTick` restart mid-create.
      *QA of ce3e2a9:* a first attempt whose LOOKUP fails never reached the create; before, one Mailercloud blip on
      that lookup made the retry treat a restore-era or hand-made draft as "ours" and, in auto mode, schedule it with no
      approval. `bc70aaa` cleared the claim's marker on that failure, which left a crash between the claim and the
      lookup's answer with the same effect.
      **Create-sent stamp (2026-10-23, owner-approved; migration `20261023170000_digest_create_sent_marker`, add-column
      only: `DigestSend.createSentAt`, nullable).** `issueCreate` writes `createSentAt` (with `createAttemptedAt`, in
      one update fenced on the claim; a lost claim calls nothing) immediately BEFORE the `createDraft()` HTTP call —
      i.e. after the lookup proved no campaign exists. Decision A's "ours" test reads `createSentAt` ("we actually
      called create"), never `createAttemptedAt` ("we claimed the step"), which keeps its claim/stale role. So a crash
      or a failed lookup before the call leaves `createSentAt` null and a draft found later is foreign (approval +
      `adopted_existing`); a crash after the stamp, before the id is saved, is ours and carries on. The `clearMarker`
      special case is gone: it is now redundant (the crash leaves the same state, and both are handled by the stamp).
      A provably-not-applied create (FATAL / 429 / `notSent`) clears both stamps. Every path that reads the marker was
      walked: the rearm (marker set), AMBIGUOUS create without a lookup (unchanged, the stamp is not read there),
      stale-claim recovery, health resume, restore adopt, Retry now / Send now — behaviour is unchanged except the
      crash-before-create case. Tests: `digestTickQa` (crash before the call → held + alert; crash after the stamp →
      ours; the stamp is set when the provider is called), the `bc70aaa` test now asserts `createSentAt` is null after
      the failed lookup and still proves the foreign draft is held; `digestTick` / `digestRunner` crash fixtures set
      both stamps, as a real crash after the call would.
    - **Complaint check — sends unconfirmed at the cut-off (owner, 23 Oct 2026):** a FAILED
      `not_confirmed_by_cutoff` send may have gone out, so the check now includes it (and a run whose only sends are
      unconfirmed is still "the most recent run"), always as UNKNOWN (`unconfirmed: true`, no delivered count). It
      never holds; the next day shows the `complaint_rate_unknown` banner, worded "it was never confirmed sent by the
      17:00 IST cut-off". Tests: `digestTick` (two cases). The complaint rule itself stays as built (§8, owner).
    - **Duplicate names (7b):** `findCampaignByName` with two exact matches throws RETRYABLE with code
      `duplicate_name`; the runner stores `duplicate_name: two campaigns named "…" exist in Mailercloud`, raises
      `duplicate_name` (blocking kind) instead of `retrying`, and keeps retrying on the policy; banner
      `duplicate_name` names the campaign.
    - **Read-only lookup CLI:** `npm run digest:lookup -- --date YYYY-MM-DD [--audience FREE|PREMIUM] [--portal …]` builds
      the Mailercloud client with `readOnly: true` (every write refused in `call()` before any request) and refuses any
      other client; lists every exact-name campaign (drafts and finished, as far as the search returns them) with id,
      Mailercloud's status word, our state and reach; never the key or an address. Reads no database.
    - **Small fixes:** the fatal startup log in `src/index.ts` goes through `safeErrorLog`; the `safeErrorLogSites`
      source scan now also reads `${…}` expressions inside template literals and flags `{ cause: err }`-style fields,
      raw `err.message` / `e.message` and `String(err)` (no new hits in `src/`); E2E_MOCK_SENDER's in-memory sender is
      shared by the routes and the tick.
14. **Staff push notifications for digest approval** (owner decision 2026-10-23: every approver may also get a push on
    their own device; the email stays). *Built 2026-10-23 (migration `20261023161008_digest_staff_push`: new table
    `StaffPushSubscription` + audit actions `STAFF_PUSH_SUBSCRIBED` / `_UNSUBSCRIBED` / `_REMOVED`; nothing existing
    changes; `src/services/staffPush.ts`, `src/routes/staffPush.ts`, `public/admin/sw-staff.js`, Digests card, Users
    column; tests `staffPush`).* **`DIGEST_STAFF_PUSH_ENABLED` defaults ON — the owner's decision** (it sends nothing
    by itself: `DIGEST_ENABLED` must be on and a staff member must have opted in).
    - **Storage:** `StaffPushSubscription` (user, endpoint unique, keys, label from the user agent, createdAt,
      lastSuccessAt, lastFailureAt, failureCount), max 10 per user. Its own table, so no reader count, campaign door
      (pacer, `/api/send`, sweeper, Queue / Review Push now — all read `Subscriber`) or backup can see it; a source-scan
      test pins that only the staff-push files touch it. **Not in the R2 backup** (`backup.ts` exclusion list): a few
      rows, inert without the VAPID key, and each approver re-subscribes with one tap after a restore. *Follow-up
      2026-10-23:* the 11th device still drops the least recently updated one, but no longer silently — a
      `STAFF_PUSH_REMOVED` audit row (`reason: 'device_limit'`, device id, label, push-service host, never the endpoint)
      and `evicted` + `deviceLimit` in the subscribe reply, which the card shows ("Your oldest device (‹label›) was turned
      off — at most 10 devices per person").
    - **Opt-in:** Digests → *Notifications on this device*. The native prompt is requested only inside the tap. States:
      On for this device / Off / Blocked in browser settings (how-to) / Add to Home Screen first (iOS Safari not
      standalone; a web manifest `admin/public/manifest.webmanifest`, scope `/admin/`, makes the Home Screen app) /
      Not available. Send a test (own device only; *2026-10-23:* at most 5 a minute and 20 an hour per signed-in user,
      keyed on the user id, not the IP → 429 `rate_limited` with a message the card shows), Stop. *After a VAPID key
      change* the card compares this browser's subscription key with `/status`'s `vapidPublicKey` and shows Off with
      "The notification key has changed…"; one tap re-subscribes and drops the old row (`replacesEndpoint`). Cookie session only; a user sees and changes only their own
      devices (`/api/staff-push/*`, endpoint POSTed, never in a URL). Admins: Users shows devices + last delivery and
      *Remove devices* (`DELETE /api/users/:id/push-devices`); deactivation deletes the user's devices, and sending also
      filters on `User.isActive`. Audit rows carry device id, label and push-service host, never the endpoint.
    - **Worker:** a separate `/admin/sw-staff.js`, scope `/admin/` (served no-cache, helmet's same-origin CORP), so
      `public/sw.js` — the readers' worker that the CMS copies to www.taxscan.in — is **unchanged**. It shows the
      notification (tag per run date + `renotify`, so 08:30 replaces 06:30), opens the payload's `/admin/…` path on its
      own origin (any other URL → `/admin/digests`), focusing and navigating an open admin tab first, and re-subscribes
      on `pushsubscriptionchange`. No click tracking. "Test on this device" now looks up `/sw.js` by scope `/`
      (`getRegistration('/')`) and waits for that registration, since the staff worker controls `/admin/` pages.
    - **Sending:** `sendDigestAlerts` = the email pass, then `pushDigestAlerts`: for `ready_for_approval` and
      `not_approved_yet`, its own claim on the same marker (`pushClaim` / `pushClaimedAt` / `pushAttempts` /
      `pushedAt` / `pushSkipped` / `pushRetryAfter`, the email's rules: one winner across processes, a stamped push is
      never repeated after a restart, ≤ 3 attempts, 10 min apart when no device took it). Independent of the email:
      a push failure never blocks an email, and an unconfigured ElasticEmail does not stop the push. Only while
      `DIGEST_ENABLED` and `DIGEST_STAFF_PUSH_ENABLED`; a marker older than 3 h is skipped (`stale`) so switching on
      late never announces a morning build. Same VAPID keypair and `web-push` (`deliverPush`, no DB side effect; TTL
      4 h, urgency high, 10 s timeout); 404/410 deletes the device; other failures count. Logs carry device ids and
      HTTP status only. E2E_MOCK_SENDER fakes this transport too.
    - **Copy:** 06:30 "Today's digest is ready — tap to review" (preview mode: "Today's digest is ready to review",
      "nothing goes to readers"); 08:30 "Digest still waiting for approval". Icon `/brand/taxscan-icon-192.png`.
    - Not verifiable headless: real delivery through a push service (the browser check stubs `PushManager` and
      checks the subscription is made with the server's VAPID key, the row, the states at 1280 and 390 px).

### Old-format layout, two-image ads, page descriptions, no unsubscribe link of ours — built (brief 2026-10-30-digest-old-format)

- **Layout** (`renderer.ts`): the built-in template follows the old hand-made Mailercloud newsletter. 900 px container
  (860 inside 20 px side padding; MSO wrapper table 900), phones collapse at ≤ 600 px (padding 10 px). A story with a
  picture is a table row: picture 280 px (`adapt-img` = full width on phones), 20 px gap, text column 560 px, top-aligned;
  headline Arial 16 px bold #000 (line-height 150 %), summary 16 px #333 (15 px above it, cut at ~220 characters on a
  word boundary, ending "…"), **Read More** 13 px below: 120 × 38 px #FEE620 square, 15 px bold #000 (VML for Outlook).
  A story without a picture is the text column alone. The date is a small line above the header bar on the page colour;
  the header keeps the logo and the Premium badge. `SUMMARY_MAX` 180 → 220.
- **Ads**: each picture ad is two blocks swapped with the old newsletter's own CSS — the desktop banner
  (`ml-mobile-hidden`, shown 860 px wide) and the mobile square (`ml-desk-hidden` + `mso-hide:all`, 300 px wide, centred,
  phone-only). No mobile square → only the desktop block (phones get the banner, as before). `DigestAd.mobileImageId`
  (additive, nullable FK to `DigestAdImage`); the R2 backup exports whole rows, so it is carried and an older backup
  restores with it null. Uploads name a role (`POST /api/digest/ad-images?role=desktop|mobile`): desktop exactly
  1720 × 400, mobile exactly 1080 × 1080, JPEG/PNG ≤ 250 KB, refusal names both sizes; no role = the older rules. Existing
  ads keep their one image as the desktop banner (any size); the Ads list tags "Needs mobile square" and "Old size — replace"
  (neither blocks sending or coverage). Content weight counts the heavier of an ad's two images.
- **Descriptions**: where the RSS excerpt is empty the build uses the article page's `og:description` (else
  `meta name=description`), from the **same** 06:30 page request that reads `og:image` (`articleImage.ts`
  `fetchArticlePages`; one fetch per article, same allowlist, same fail-open). Stored in the frozen item's existing
  `excerpt` field — **no new column**. Entities decoded, tags stripped, whitespace collapsed.
- **Unsubscribe**: our own "Unsubscribe from this digest" link (href `{{unsubscribe_link}}`, which Mailercloud never
  expanded) is gone from the HTML and text; Mailercloud's appended footer is the unsubscribe. The template checklist no
  longer demands it and refuses `{{unsubscribe_link}}`; the renderer also refuses it at send time for an already-active
  template (the build then falls back to the built-in one). Runbook §2.1 closed.
