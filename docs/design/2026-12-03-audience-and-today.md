# Today + Reports → Audience — design proposal (2026-12-03)

Proposal only. Nothing has been built. Owner decisions of 3 Dec are taken as fixed: Today becomes the landing
page, subscriber trends move to a new **Audience** tab on Reports, history is reconstructed (marked "estimate")
plus an exact daily snapshot, and the Dashboard goes once both are live.

The look is inherited: `.report-sheet`, `.heat` tables, `--border`/`--muted`/`--primary`, `tabular-nums`,
`#16a34a`/`#dc2626` for up/down, `.banner warn|err`, `class="stack"` cards on phones (≤720 px), 16 px fields.
The one new visual idea is the **gained-vs-lost chart** (§2.2). Everything else should look like it was
always there.

## 1. Today (new landing screen, `/today`)

### 1.1 What it is for
"Does anything need me right now, and is today going normally?" Opened first thing, often on a phone,
read in five seconds. It is not a place for trends (those are on Reports) and it holds no lifetime totals.

### 1.2 Wireframes

```
Desktop (1366 px)
Taxscan Push  [Today]  Push  Social  Email  Reports                     Admin ▾  ADMIN  Account ▾
───────────────────────────────────────────────────────────────────────────────────────────────────
 Today · Wed 3 Dec                                               Checked 10:42 IST   [Refresh]

 Needs you                                                                        4 items
 ┌─────────────────────────────────────────────────────────────────────────────────────────────┐
 ▌ Premium digest is waiting for approval. Sends at 09:00 once approved;      [Open Digests]   │ red edge
 ▌ unsent by 17:00 it is skipped.                                                              │
 ├─────────────────────────────────────────────────────────────────────────────────────────────┤
 ▌ Facebook · Taxscan: 2 posts failed in a row.                               [Open Facebook]  │ red edge
 ├─────────────────────────────────────────────────────────────────────────────────────────────┤
 ▌ LinkedIn · Shopscan is held until 05:30 IST (daily limit). Clears itself.  [Open LinkedIn]  │ amber
 ├─────────────────────────────────────────────────────────────────────────────────────────────┤
 ▌ 3 articles in the Review queue.                                            [Open Review]    │ navy
 ▌ 6 WhatsApp channel posts not marked yet · 2 premium-group pairs waiting.   [Open WhatsApp]  │ navy
 └─────────────────────────────────────────────────────────────────────────────────────────────┘

 So far today
   Pushes        14 sent · 2,412 clicks                                       (3,011 reach each)
   Digest        Premium sent 09:02 · 1,931 · Free not pressed
   Social posts  LinkedIn 9 · Facebook 21 · Telegram 14 · WhatsApp 8 of 14 marked
```

```
Phone (390 px)                       When nothing is wrong
Taxscan Push                ☰        Taxscan Push                ☰
Today · Wed 3 Dec      [Refresh]     Today · Wed 3 Dec      [Refresh]
┌─────────────────────────────┐
▌ Premium digest is waiting   │      ✓ Nothing needs you right now.
▌ for approval. Sends 09:00.  │        Checked 10:42 IST.
▌ [ Open Digests          ]   │
├─────────────────────────────┤      So far today
▌ Facebook · Taxscan: 2 posts │      Pushes   14 sent · 2,412 clicks
▌ failed in a row.            │      Digest   Premium sent 09:02 · 1,931
▌ [ Open Facebook         ]   │      Social   LinkedIn 9 · Facebook 21
└─────────────────────────────┘               Telegram 14
So far today                         WhatsApp 14 of 14 marked
Pushes   14 sent · 2,412 clicks
...
```

Layout rules: one column, left aligned, max ~880 px wide on desktop (it is a list, not a grid of tiles).
Each attention row = one plain sentence that says what is wrong and what happens if nobody acts, plus one
button named after where it goes. The coloured left edge reuses the social-page banner language
(`PageStatusBanner.vue`): **red = needs a person, amber = clears by itself, navy = work waiting**. Order:
red, then time-bound (digest approval), amber, navy. On phones the button goes full width under the sentence
(≥44 px tall). "So far today" is a definition list, one line per channel, numbers `tabular-nums`.

### 1.3 Elements

| Element | Question it answers | Data | Empty / error state |
|---|---|---|---|
| Digest row | Is a digest waiting for my approval, or did one fail / get skipped? | existing `GET /api/digest/status` (`today`, `attention`) | No row when nothing is due. Digest off → no row. Fetch failed → navy row "Couldn't check the digest. Open Digests." |
| Review queue | Are articles waiting for an editor's decision? | existing `GET /api/review` (count only) | 0 → no row |
| Social pages | Is any page failing, held, or paused? | existing `GET /api/social/pages` (`paused`, held, failing — same `bannerKind()` as the page screens) | All fine → no row. One row per affected page, the server's own sentence. |
| WhatsApp channel | Are pushed articles still unmarked for the channel? | existing `GET /api/whatsapp/queue?date=<today IST>` (rows not Posted/Skipped) | 0 or WhatsApp off → no row |
| Premium group | Are story pairs waiting for the premium groups? | brief `2026-12-03-whatsapp-premium-group` (not built) | Hidden until that screen exists; then merged into the WhatsApp row as shown |
| Backup | Did last night's off-site copy fail or go stale (>50 h)? | existing `GET /api/backup-status` | ok → no row; red row otherwise (wording from today's Dashboard banner) |
| Report email | Did a scheduled coverage email fail or reach only some people? | existing `GET /api/reports/email-status` | ok → no row; red row |
| Calm line | Is everything fine? | derived: zero rows above | "Nothing needs you right now. Checked HH:MM IST." Never shown while any check failed to load. |
| So far today | Is today going normally? | **new** `GET /api/today` numbers block: pushes + clicks today (`campaignStats()`, the single rolled+live implementation), digest sent counts (digest status), social posts per page by IST day | 0 before the first push: "No pushes yet today (quiet hours until 07:00)". A line whose channel is off is left out. |

Recommended shape: **one new `GET /api/today`** that calls the existing services server-side and returns
`{ attention: [...], today: {...}, checks: { digest: 'ok'|'failed', ... } }`, so a phone makes one request
and each check fails on its own (a failed check becomes its own row, never a blank screen). Postgres only;
no Mailercloud, LinkedIn, Facebook or GA call on the request path. Refresh on load, on the Refresh button
and when the tab regains focus — no polling.

### 1.4 What each role sees

| Item | PUBLISHER | ADMIN |
|---|---|---|
| Digest approval / failed / skipped | yes (all users approve) | yes |
| Review queue, WhatsApp, premium group | yes | yes |
| Social page failing / held | yes (Retry / Skip are open to staff) | yes |
| Social page paused | one muted line "paused by an administrator", no button | yes, with "Open … (Resume)" |
| Backup failure, report-email failure | no (they cannot act on it) — see question 2 | yes |
| Audience writer refused / sync breaker | no | yes (today on the Digests Audience card) |
| Activity, Users | never on Today | never on Today (stay under Admin ▾) |

### 1.5 Moving off the Dashboard
`/` and `/dashboard` redirect to `/today` (bookmarks keep working); the router's "bounce a PUBLISHER to the
dashboard" fallbacks (`router.ts:85,110,117`) point at `today`. The top-row section "Dashboard" becomes
"Today". Lifetime tiles, Sources, 30-day growth sparkline and the lifetime funnel are retired — their honest
versions are on Audience. Recent campaigns already lives on Campaigns. `Dashboard.vue`, `MetricCard`,
`FunnelStat`, `SparkLine` go if nothing else uses them; `/api/metrics` stays until nothing calls it.

## 2. Reports → Audience (new sixth tab)

### 2.1 Wireframes

```
Desktop (1366 px)
Weekly  Monthly  Custom  Reads  Surfaces  [Audience]
┌ report-sheet ─────────────────────────────────────────────────────────────────────────────────┐
│ Push audience · weeks Mon–Sun IST      [Weeks] Months  Custom…        [Copy image] [Download] │
│                                                                                               │
│  2,819 active subscribers            ▼ 23 vs previous week      Gained 176   Lost 199          │
│  at end of Sun 29 Nov                ▼ 45 since 14 Sep                                         │
│                                                                                               │
│  Active subscribers (line)                                                                    │
│ 3100 ┤          ●╮                                                                             │
│ 2950 ┤ ●──●───╯   ●──●╮      ●──●──●──●──●                                                      │
│ 2800 ┤                ●────╯               ● (Nov 30, partial)                                 │
│      ╞════ estimate ════════════════════════════╡ exact from snapshot start ──▶               │
│                                                                                               │
│  Gained and lost each week (diverging bars, same x-axis as the line above)                    │
│ +300 ┤       ▓▓    ▓▓                                                                          │
│      ┤ ▓▓ ▓▓ ▓▓ ▓▓ ▓▓ ▓▓ ▓▓ ▒▒ ░░     ▓ recapture   █ soft prompt (new people)   ░ rotation   │
│    0 ┼─•──•──•──•──•──•──•──•──•──    • net (dot on the zero line's side it lands)            │
│      ┤ ▇▇ ▇▇ ▇▇ ▇▇ ▇▇ ▇▇ ▇▇ ▇▇ ▇      ▇ lost (expired + unsubscribed)                         │
│ −300 ┤                                                                                         │
│        5O 12O 19O 26O 2N  9N 16N 23N 30N                                                       │
│                                                                                               │
│  Prompt grants per day                v1 0.4/day │v2 5.5/day        │real-scroll 3.8/day      │
│   ▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁│▅▇▆▅▆▃▇▅▆▄▅▆│▄▃▅▃▄▄▂▄▃▅▄▃▄▃▄▃▄▃▄▃▄▃              │
│                            22 Oct v2          3 Nov real-scroll                               │
│                                                                                               │
│  Week by week                     trend   5 Oct  12 Oct  …  16 Nov  23 Nov  30 Nov*  Δ vs prev │
│  Active at week end               ╱╲_─    3,062  3,003  …   2,842   2,819      —     ▼ 23      │
│  Gained                            ─╲_        …      …  …     ~199    ~176      …     ▼ ~12%    │
│    of which soft prompt (new)      _╱─       10      8  …      21      27      13     ▲ 6       │
│    of which recapture              ╲_        172    221  …     158     129      79     ▼ 18%     │
│  Lost                              ─╲─        …      …  …       …    ~199      …               │
│  Unsubscribed (reader chose)       ──         …                                                │
│  Click rate                        ╲─         …                                                │
│  Delivery                          ──         …                                                │
│ * partial week. Columns before <snapshot start> are estimates (hatched header).               │
└───────────────────────────────────────────────────────────────────────────────────────────────┘
```

```
Phone (390 px)
Audience                    [Share image]
[Weeks] Months  Custom…
2,819 active subscribers
▼ 23 vs previous week
Gained 176 · Lost 199
┌ line, full width, 140 px ─────┐
└───────────────────────────────┘
┌ gained/lost, last 8 weeks ────┐   (scrolls sideways inside its box when >8 columns;
└───────────────────────────────┘    the newest week is scrolled into view)
┌ grants per day, 60 days ──────┐
└───────────────────────────────┘
Week by week   (sticky row labels, columns scroll — the existing heat-table phone rule)
```

### 2.2 The new idea: gained and lost on one axis
The question the old sparkline hid: *is the base actually shrinking?* Gains go **up** from a zero line, losses
go **down** from it, in the same column, so a week where the red bar is longer than the green one reads as a
loss without reading a number. A small navy dot marks net (gained − lost) for each week; a run of dots below
the line is the shrinking base. The bar is stacked by source so the honest point is visible too: most of the
"gained" is **recapture** (the same browsers re-registering after endpoint rotation), and only the darkest
slice is new people from the soft prompt. Colours: gains in the existing up-green family (soft prompt
`#16a34a`, recapture a lighter tint, rotation the lightest), losses in a muted `#dc2626` tint, net dot
`--primary`. Both charts share one x-axis and one column width with the table below, so a week lines up top
to bottom.

### 2.3 Charts — choices and reasons

| Chart | Choice | Why |
|---|---|---|
| Active subscribers | line, navy, y-axis not from zero (labelled) | a level over time; a small fall on ~2,800 must be visible, and a bar from zero would flatten it |
| Gained vs lost | diverging stacked bars + net dot | puts the two flows on one baseline; the net is the answer, the sources are the explanation |
| Where gains come from | stacked inside the gained bar (not a separate chart, no pie) | the share of new people is read against the total it belongs to |
| Prompt grants per day | daily columns + a step line of each version's average, vertical rules at 22 Oct (v2) and 3 Nov (real scroll) | the change is a step between versions; daily noise stays visible but secondary |
| Click rate, unsubscribes, delivery | rows in the week-by-week `.heat` table with a `TrendLine` before the numbers (Surfaces pattern) | small numbers that need exact values and a Δ, not a chart of their own |

### 2.4 Elements

| Element | Question | Data | Empty / error |
|---|---|---|---|
| Headline | How many subscribers do we have, and which way did it move? | new `GET /api/reports/audience` | Snapshot not started and reconstruction fails → "Audience figures aren't ready yet." |
| Active line | Is the real base growing or shrinking? | snapshot rows; before snapshot start, reconstruction (`Subscriber.createdAt`, `status`, `updatedAt` as the expiry time) | estimate span drawn dashed + hatched band labelled "estimate" |
| Gained vs lost | Are we losing faster than we gain? | gains = `SUBSCRIBED` events by `meta.source` (kept forever by event retention); losses = rows turned EXPIRED (prune on 404/410) + `UNSUBSCRIBED` events | a week with no data shows an empty column with "—", never a 0 bar |
| Grants per day | Did the prompt versions change sign-ups? | `PROMPT_ACCEPTED` events by IST day (kept by retention); version dates fixed in code | before 15 Oct the funnel events don't exist: band labelled "not measured" |
| Week-by-week table | Exact figures + Δ vs previous period | same endpoint; click rate per week via `campaignStats()` over campaigns pushed that week (no new per-campaign query) | `—` = no data, distinct from 0 (Surfaces rule) |
| Share image | One forwardable summary | `ShareCard.vue` model: hero "2,819 active subscribers", delta "▼ 23 vs previous week", secondary "Gained 176 · Lost 199"; list 1 "Where this week's gains came from" (3 rows), list 2 "Net change, last 5 weeks" | built from the screen's computeds only |

Server contract (new): `GET /api/reports/audience?mode=weeks|months` (12 weeks / months since go-live,
≤18) or `?from&to` (≤400 days, compared against the equally long span before it), returning
`{ columns[{label, start, end, partial, estimate}], compare: {current, base}, rows, grantsDaily[],
promptVersions[], snapshotFrom, dataThrough }`. **The client uses the server's `compare`**, never its own
column inference (the Surfaces inversion lesson). Cached like `/api/reports` (60 s).

Snapshot (new, additive migration): `SubscriberDailySnapshot { portal, date (IST), active, gainedBySource
Json, expired, unsubscribed }`, written by a 00:05 IST cron for the day just ended, idempotent, in the R2
backup. Exact from its first day; everything earlier is the reconstruction and says so.

Caveats shown once under the chart, in plain words: an expired row's `updatedAt` is only an estimate of when
it died; a rotated browser can be counted twice for a few days (new row active, old row active until the
next send prunes it), so "gained" and "lost" both include the same re-registrations, which cancel in the net.

## 3. Cost and risk (for the brief)
Backend: `/api/today`, `/api/reports/audience`, snapshot table + cron (migration → full suite). Client:
`Today.vue`, an Audience block in `Reports.vue` (or its own component — Reports.vue is 1,958 lines), router +
NavBar section rename, retire Dashboard. Guide: landing page + new Audience section; check the printed pages.
Verify in a real browser at 1366/1920 and in a 390 px same-origin iframe, as ADMIN and PUBLISHER, with an
all-quiet day and a day with every kind of row; check the gained/lost box doesn't clip inside its
`overflow:hidden` frame. Share-image export goes to the owner to try.

## 4. Questions for the owner

1. **Ship the daily snapshot first, ahead of the screens?** Each day it isn't running is a day that stays an
   "estimate" forever. **Recommendation: yes — a small backend-only release this week; the screens follow.**
2. **Should a PUBLISHER see backup and report-email failures on Today?** They can't fix them.
   **Recommendation: no; ADMIN only. A PUBLISHER's Today stays about their own work.**
3. **What is "gained" in the headline?** Recapture and rotation are mostly the same browsers coming back.
   **Recommendation: keep the headline as active + net change (which is honest either way), show all sources
   in the bar, and name soft prompt as "new people" so the real growth is the darkest slice.**
