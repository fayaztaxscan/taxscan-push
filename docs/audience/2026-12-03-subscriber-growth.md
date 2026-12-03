# Subscriber growth: re-asking and losses (3 Dec 2026)

Audience strategist, read-only. Source: prod Postgres (`Subscriber`, `Event`), SELECT-only, aggregates only;
the SDK (`public/taxscan-push.js`, `public/sw.js`) and `src/lib/push.ts`. IST weeks start Monday.
"Measured" = counted in our tables. "Inferred" = my reading of those counts. "Outside" = public sources, not ours.

## Scorecard of last review's bets
None to score. This is the first review in `docs/audience/`. Score this one's bets on about 7 Jan 2027.

## The short answer
- The base did not fall steadily. **Measured:** about 3,060 on 12 Oct, about 2,780 on 26 Oct, about 2,850
  through November, **2,803 ACTIVE today**. Most of the drop came on **one day: 21 Oct, 237 expiries**, against
  about 35 on a normal day. 224 of those were Android browsers and 157 had been subscribed for more than 30 days.
- Since 2 Nov the net change is about **−20 a week**. Recapture is shrinking and it is the main source of new
  rows, so that number will get worse.
- Readers who say no are **already asked again after 7 days**. The bigger leak is elsewhere: **half of the
  readers who tap "Turn on alerts" never finish the browser's own prompt.**

## How re-asking works today (read from the SDK)
| What the reader did | When the card can show again |
|---|---|
| "No thanks", ×, or Esc on our card (`PROMPT_DECLINED`) | after **7 days** (`dismissDays: 7`, stored in localStorage) |
| Tapped Allow, then closed or ignored the browser prompt, or Chrome showed its quiet bell (`PROMPT_IGNORED`) | after **7 days** |
| Tapped Allow, then blocked in the browser prompt (`PROMPT_BLOCKED`) | **never** (permission is "denied") |
| Saw the card and did nothing (left the page or scrolled on) | **on the next eligible page, with no cooldown** |
| Cleared site data, private window, or a new browser | immediately (we keep no identity) |

So "re-ask after 14 days on mobile" would mean asking *less* often than today.

## Findings
1. **Funnel, 4 Nov–2 Dec (29 days, v2 + real-scroll). Measured.** 17,823 shown → 4,991 declined (no 1,020 ·
   × 3,924 · Esc 47) → 287 tapped Allow → **109 granted (3.8/day)**, 25 blocked, **141 ignored**.
   Grants per prompt shown, by trigger: dwell 79/9,597 = 0.82%, scroll 28/6,401 = 0.44%, second page 2/1,798 = 0.11%.
2. **The browser step loses half of the willing readers. Measured.** Of 287 Allow taps, 141 (49%) end in
   IGNORED, compared with 109 (38%) granted. On mobile it is 68 of 122 (56%), on desktop 73 of 165 (44%).
   These readers said yes to us. Today each of them gets a 7-day silence.
3. **How many decliners come back cannot be counted. Said plainly.** Prompt events carry no browser id (by
   design), so "repeat shows per browser" cannot be derived. What can be measured: about 1,200 declines a week,
   63% on desktop, 95% on a first page, and 79% by the ×, which reads more like "not now" than "no" (inferred).
   70% of shows get no answer at all (12,545). Those browsers are shown the card again on their next page, so a
   large share of "shown" is very likely already repeats (inferred).
4. **Loss happens early. Measured.** Of 2,132 expiries between 5 Oct and 29 Nov, by how long the subscription
   had lasted: <1 day 519 · 1–7 days 514 · 8–30 days 408 · 31–90 days 472 · >90 days 219. That is **48% within
   a week.** Rows created 12 Oct–15 Nov that died within 7 days, by source: recapture 577/1,083 (53%),
   soft-prompt 41/117 (35%), pushsubscriptionchange 37/57 (65%). Still active today: soft-prompt
   **66/117 (56%)**, recapture 353/1,083 (33%).
5. **Many very early losses look like dead or rotated endpoints, not readers leaving.** Rows created ≥5 Nov
   that expired 9–29 Nov (325): 26 expired with no delivery at all (median 0.4 h) and 73 after 1–3 deliveries
   (median 1.4 h). About 20% of the short-lived expired rows get a new row with the identical browser string
   above the chance rate (a "successor" row follows 69% of them, against 49% a week earlier as the chance
   baseline). That is a rotation signal, but browser strings are shared by many people. **Rotation cannot be
   separated from real loss row by row; that needs a per-browser id, which we do not store.**
6. **Browser family is the clearest split. Measured, 5 Oct–29 Nov.**
   - Chrome Android: 1,312 active, 1,060 expired, 809 new.
   - Chrome Windows: 774 active, 587 expired.
   - **Samsung Internet: 392 active, only 22 expired**, with 21 pushes a day and the *lowest* click rate (0.16%).
   - Firefox: 136 active, 265 expired. It also shows only about 2 deliveries a day per active subscriber, which
     needs a look (finding 9).
   - iOS: 3 active.
   - 0 `UNSUBSCRIBED` events since September: no reader uses our own unsubscribe.
7. **The 21 Oct batch fits Chrome taking permission away on its own. Inferred.** Outside: since October 2025
   Chrome (Android and desktop) automatically removes notification permission from sites that send a lot and get
   very little engagement, and tells the user it did so
   ([Google](https://blog.google/chromium/automatic-notification-permission/),
   [TechCrunch](https://techcrunch.com/2025/10/10/google-chrome-silences-those-pesky-notifications/)).
   Google has not published the threshold. Our side of it: 1.72M deliveries and 3,666 clicks between 3 and
   30 Nov, a **0.21% click rate**, about 21 a day per subscriber. Samsung, which has no such feature, barely
   loses anyone at an even lower click rate. That points to the browser, not readers' annoyance, as the main
   cause of loss. After a revocation the permission goes back to "ask", so those readers can see our card again.
   Recapture cannot reach them.
8. **Engagement among survivors. Measured.** Of rows created 5–22 Nov and still active, 29% have clicked at
   least once. Of rows that expired, 9.5% had.
9. **Open anomaly.** In November Firefox active rows received about 2 deliveries a day where every other
   browser received about 21. This may be failed sends or Mozilla rate limiting. Worth one look by a developer
   (in `FAILED` meta). Not concluded here.

## Where the base is in 8 weeks (about 28 Jan 2027). Inferred.
- **If today's rate holds** (about −20 a week): **about 2,640.**
- **If recapture keeps falling about 12% a week** (239 → 167 → 145 → 127 in November): we lose about 420 rows,
  and about a third of recapture rows survive. **About 2,500.**
- **If there is another 21 Oct–style Chrome batch:** a further 150–200 lost. **About 2,350.**
- **Central estimate: about 2,500 (range 2,350–2,650).**

**Soft-prompt grants needed to hold flat.** 56% of soft-prompt rows survive, so each grant adds about 0.56
lasting subscribers.
- Now: about 25 grants a week (measured). To cover −20 a week it needs about **+36 a week, about 60 in total**.
- Once recapture has faded (net about −45 a week): about **105 a week**.
- That is **2.5–4× today's grants.** Prompt tuning alone will not get there. A visible button, an alerts page,
  promotion, and keeping the readers Chrome would otherwise take away all have to contribute.

## Ideas, ranked by value ÷ effort
**A. Second chance for "ignored" readers (best ratio).**
- Evidence: finding 2, about 34 readers a week who tapped Allow and then lost the browser prompt.
- Reader's seat: "I said yes and nothing happened."
- Change: after `PROMPT_IGNORED`, wait 1 day instead of 7. The next time, show the card with one line, "Your
  browser didn't finish — tap Turn on alerts, then Allow". The card always comes first; we never trigger the
  native prompt directly. Tag these shows `trigger: retry`, a new allow-list value.
- Effect: +5 to +15 grants a week.
- Test: 3 weeks before/after, judged on grants/day.
- Success: grants/day up ≥ 1.0 against the 3.8/day baseline.
- Stop: blocked/Allow-tap rises above 20% (baseline 9%), or no gain after 3 weeks.
- Risk: a little nagging, but only for readers who already said yes.

**B. Measure before changing any cooldown.**
- Evidence: finding 3. We cannot see returners.
- Change: add a coarse `asked` bucket (1 / 2 / 3+) from a localStorage counter to the prompt meta. No id.
- Run it 2 weeks. Then decide whether × deserves a shorter wait (3 days) than "No thanks" (30 days).
- Effect: none by itself. It decides the cooldown question with data, not a guess.
- Risk: none to readers.

**C. Tag the approved "Get alerts" button and /alerts page from day one.**
- Already approved by the owner.
- Give them their own `trigger` value (e.g. `button`) so their grants show separately in the funnel.
- A button tap is a fresh request, so it must bypass the 7-day dismissal. Decliners who change their mind are
  the cheapest growth we have.
- Success: ≥ 10 button grants a week by week 3.

**D. Ask harder where readers stay.**
- Evidence: Samsung Internet keeps its subscribers (22 expiries against 392 active).
- Change: none in code. Look at grants by browser family once the `asked` meta exists. If Samsung's grant rate
  is similar, place the button prominently on mobile.

**E. Protect the base against Chrome's automatic revocation (owner decision, touches pushes).**
- Evidence: findings 6–8.
- Change: a 4-week trial at a lower volume, best-first, for example 12 a day.
- Measure: Chrome Android expiries of rows older than 30 days each week, with Samsung as the untouched comparison.
- Success: those expiries down ≥ 30%.
- Stop: total clicks a day down > 25%.
- Risk: fewer stories reach readers. **The "About 20 a day" claim in the prompt copy would need re-checking.**
  It is the highest effort and highest stake, so it comes last.

## The owner's ideas, argued
- **"Re-ask decliners after 14 days on mobile."**
  - For: mobile readers decline at the same rate as desktop, so they are no special nuisance.
  - Against: today's wait is 7 days, so 14 means fewer asks and fewer grants. Grants per show are tiny (0.61%),
    so the extra asks cost little.
  - I'd keep 7 until B gives us data.
- **Button + /alerts page + promotion (already yes).**
  - Agreed. These are the only levers big enough for the 2.5–4× gap.
  - Ask the CMS to keep the button on the page as a fixed element, not behind the 6 s SDK injection, so it is
    tappable at once.

## What I would not do
- I would not trigger the native prompt without our card, or re-ask readers who blocked.
- I would not shorten the "no answer" path: it already has no cooldown.
- I would not treat the 11,394 EXPIRED rows as people who left.
- I would not cut volume without E's measured trial and the owner's yes. The live audience is not a test bed.

## Recommendations
1. **Second chance for ignored Allow taps (idea A).**
   - Evidence: 141 of 287 Allow taps were lost in the browser step.
   - Test: wait 1 day, show the card with the "finish" line, run 3 weeks before/after.
   - Stop: blocked/Allow-tap above 20%, or grants/day not up ≥ 1.0.
   - **Owner: approve a brief for this SDK change? Recommend yes.**
2. **Add the `asked` bucket to prompt meta (idea B).**
   - Evidence: returners cannot be counted today.
   - Test: 2 weeks of data, then a cooldown decision.
   - Stop: none needed; measurement only.
   - **Owner: approve? Recommend yes, in the same brief as 1.**
3. **Button / alerts page gets its own `trigger` and bypasses the dismissal (idea C).**
   - Evidence: the 2.5–4× grant gap.
   - Test: weekly button grants.
   - Success: ≥ 10 a week by week 3.
   - Stop: none, it is opt-in.
   - **Owner: confirm the button ignores the 7-day dismissal? Recommend yes.**
4. **Leave the 7-day cooldown unchanged for now. Do not move to 14 days on mobile.**
   - Evidence: finding 3, and today's rule already re-asks at 7 days.
   - **Owner: agree to wait for 2's data? Recommend yes.**
5. **Volume trial against Chrome revocation (idea E).**
   - Evidence: the 21 Oct batch and Samsung as the comparison.
   - Test: 4 weeks at about 12 a day.
   - Success: older Chrome Android expiries down ≥ 30%.
   - Stop: clicks a day down > 25%.
   - **Owner: willing to consider after 1–3 have run? Recommend "not yet". First have a developer check the
     Firefox anomaly and whether any batch like 21 Oct repeats.**

---
**Planning correction, 3 Dec 2026 (verified read-only):** the Firefox finding is **wrong**. Active subscribers older than 8 days, last 7 days, SENT per subscriber per day: Chrome Android 22.6, Chrome desktop 22.5, Samsung 22.7, **Firefox 22.7**, Edge 22.4. Firefox delivery is normal; drop that open item. The 21 Oct spike is confirmed (237 expiries vs 16–44 on the days around it). FAILED in the last 7 days: Chrome Android 479, Chrome desktop 321, Edge 37, Samsung / Firefox 0.
