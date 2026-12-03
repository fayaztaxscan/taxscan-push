# Brief: digest footer "Taxscan website" link carries the digest UTM

- **Date / name:** 2026-12-03-digest-footer-website-utm  →  branch `build/digest-footer-website-utm`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first)

## Goal
In every digest the footer's "Taxscan website" icon link goes to
`https://www.taxscan.in/?utm_source=taxscan-digest&utm_medium=email&utm_campaign=digest-<date>-<aud>&utm_content=footer`,
so visits from it are counted as digest visits. The other four footer icons (Facebook, X, Instagram, LinkedIn) and the
`mailto:info@taxscan.in` contact link stay exactly as today, with no UTM.

## Why (owner's words)
> Owner, 16 Nov 2026: yes to tagging the footer website link (`utm_content=footer`). This changes the 29 Oct "fixed footer
> links carry no UTM" ruling for that ONE link only; social icons and the mailto stay plain. Confirmed again 3 Dec
> ("go with recommendation").

## Scope
**In:**
- `src/services/digest/renderer.ts`, the `{{social}}` row (≈ line 1030): the `website` entry's href goes through the
  existing `withUtm(href, { campaign: utmCampaign, content: 'footer' })`. The other four use `l.href` unchanged. Pass the
  digest's `utmCampaign` into wherever the social row is built (the same value that the header link and stories use).
- The link checks must still accept the result. The rendered-email check (`templates.ts` ≈ 489) already accepts it as an
  allow-listed taxscan.in link. Verify that, and verify `templateLinks` (renderer ≈ 1200) still runs on template SOURCE
  only, so it never re-tags the `{{social}}` output with `utm_content=template`.
- Update the `SOCIAL_LINKS` doc comment (≈ 181): four links carry no UTM; the website link carries the digest UTM with
  `content: 'footer'` (owner, 16 Nov 2026).
- `docs/EMAIL_DIGEST_DESIGN.md` line ≈ 396: add `footer` to the `utm_content` examples (`item3|ad-<id>-slot2|header|footer`).

**Out (do not build):**
- No UTM on Facebook / X / Instagram / LinkedIn icons or on the mailto.
- A website URL a template author wrote BY HAND in a custom template (`href="https://www.taxscan.in/"` outside
  `{{social}}`) keeps today's behaviour (exempt via `isSocialUrl`, untagged). Do not change `isSocialUrl` / `SOCIAL_HREFS`.
- Plain-text part: it has no social row today. No change.
- No change to the header link (`utm_content=header`), stories or ads.
- No change to already-frozen `DigestSend.html` (only future builds carry the tag).

## Acceptance tests
Each one must PASS in the REPORT.
1. Built-in template, Premium and Free: the rendered HTML has exactly one `<a>` whose href starts with
   `https://www.taxscan.in/?` and contains `utm_content=footer`, `utm_source=taxscan-digest`, `utm_medium=email` and
   `utm_campaign=digest-<that run date>-premium|free`.
2. The four other social hrefs appear exactly as in `SOCIAL_LINKS` (string-equal, no `utm_`), and the mailto is unchanged.
3. A custom template that uses `{{social}}` renders the same tagged website link, and it is NOT re-tagged
   (`utm_content=template` does not appear on it, and `utm_content` appears once in that href).
4. The template checklist (`templates.ts` link check) reports no link problem for the built-in template and for a
   `{{social}}` custom template.
5. A custom template with a hand-written `href="https://www.taxscan.in/"` (outside `{{social}}`) is unchanged from
   today: accepted, and that href is untagged.
6. Existing tests that pinned the five hrefs (e.g. `digestLookalike.test.ts` ≈ 334/352, the `FIVE` list) still pass, or
   are updated ONLY where they asserted the rendered website href had no UTM. Say which in the REPORT.
7. Size budget unaffected in practice: report the rendered byte delta for the built-in template (expected ~+120 B).

## Files
- `src/services/digest/renderer.ts`: social row, doc comment.
- `docs/EMAIL_DIGEST_DESIGN.md`: one example line.
- Tests: new cases in `src/__tests__/digestLookalike.test.ts` (or a new `digestFooterUtm.test.ts`); adjust any pinned
  expectations in `digestRenderer.test.ts`, `digestTemplates.test.ts`, `digestOldFormat.test.ts`, `digestPolish.test.ts`.

## Constraints
- Flag: none. A one-link change in email output, owner-approved; rollback = revert.
- Migrations: none.
- Full suite: no. Area tests: `src/__tests__/digest*.test.ts`.
- Docs that ship with it: the design-doc line above. No admin guide change (the guide does not describe footer UTMs).
  If you find a guide or screen sentence saying the footer links carry no UTM, fix that sentence and say so.
- Must not: change `withUtm`, `isSocialUrl`, `SOCIAL_HREFS`, the contact line, or the plain-text part.

## Context the builder needs
- `withUtm` is the single UTM function (renderer ≈ 411); `digestUtmCampaign(runDate, audience)` gives the campaign.
- The header link already does exactly this with `content: 'header'` (renderer ≈ 581): copy that pattern.
- Live digest sends at 09:00 IST daily. The release goes to production only after a Release check and the owner's yes,
  outside 07:45–10:00 IST.
