# Report: digest footer "Taxscan website" link carries the digest UTM

- **Brief:** `docs/briefs/2026-12-03-digest-footer-website-utm.md`
- **Branch:** `build/digest-footer-website-utm`, base `acb8fe6` (origin/develop, the brief commit)
- **Code commit:** `9d2c4cc` `feat(digest): footer website link carries the digest UTM, utm_content=footer (brief 2026-12-03-digest-footer-website-utm)`
- **Built:** 3 Dec 2026. All seven acceptance tests PASS.

## Files changed
- `src/services/digest/renderer.ts`: the `{{social}}` row now draws the `website` link through the existing
  `withUtm(href, { campaign: p.utmCampaign, content: 'footer' })`; the other four icons use `l.href` unchanged.
  `utmCampaign` (the same value the header link and stories use) is passed into `templateValues` through the
  `HtmlParts` type. The `SOCIAL_LINKS` doc comment and the row's inline comment now say "four carry no UTM; the
  website link carries the digest UTM with `content: 'footer'` (owner, 16 Nov 2026)".
- `src/__tests__/digestLookalike.test.ts`: one existing test updated (see acceptance 6) and six new tests in the same
  `describe` (it shares `FIVE`, `render`, `cfg`).
- `docs/EMAIL_DIGEST_DESIGN.md` (§4, the `renderer.ts` row): `utm_content=item3|ad-<id>-slot2` became
  `item3|ad-<id>-slot2|header|footer`, plus one clause saying `footer` is the footer website icon, the one footer link that
  carries the UTM.

Not touched, as the brief required: `withUtm`, `isSocialUrl`, `SOCIAL_HREFS`, `templateLinks`, the contact line, the
plain-text part, `templates.ts`.

## Migrations
None.

## Flags / env
None (brief: rollback = revert).

## Test results (verbatim)
- `npx tsc -p tsconfig.json --noEmit`: exit 0, no output.
- `npm run lint` (`eslint "src/**/*.ts"`): exit 0, no output.
- New + updated tests (`jest src/__tests__/digestLookalike.test.ts`):
  `Test Suites: 1 passed, 1 total` / `Tests:       41 passed, 41 total`
- Area (`jest src/__tests__/digest`, all 28 `digest*.test.ts` files in one process):
  `Test Suites: 28 passed, 28 total` / `Tests:       876 passed, 876 total`
- Full suite: **not run** (brief says `Full suite: no`; no schema, auth, send path, config or `useApi` change).
- `npm run build:admin`: not run (no `admin/` change).

Do the new tests catch the fault? One temporary edit (the website link drawn as `esc(l.href)` again), restored with
`git checkout -- src/services/digest/renderer.ts` (blob hash identical to the commit) before the runs above:
`Tests:       6 failed, 35 passed, 41 total`. (The 6 are the updated row test and five of the six new ones; "the other four
links and the mailto are exactly as before" rightly passes either way.)

## Acceptance tests
1. **PASS.** Built-in template, Free and Premium: exactly one `<a>` whose href starts with `https://www.taxscan.in/?` and
   contains `utm_content=footer`; parsed with `URL`, source `taxscan-digest`, medium `email`, campaign
   `digest-2026-10-29-free` / `digest-2026-10-29-premium`, content `footer`. The header link still has exactly one
   `utm_content=header`.
2. **PASS.** The four other social hrefs each appear once, string-equal to `SOCIAL_LINKS`, no `utm_`; the only `mailto:`
   is `mailto:info@taxscan.in`, still drawn as `<a href="mailto:info@taxscan.in" …`. Inside the social row there are
   exactly 4 `utm_` occurrences, all on the website link.
3. **PASS.** A custom template with `{{social}}` (the built-in plus a hand-written `https://www.taxscan.in/about` link)
   renders the same tagged website link; `utm_content=` appears once in it; `utm_content=template` is not in the social
   row. The template's own `/about` link still gets `utm_content=template`, proving `templateLinks` runs on the template
   SOURCE only and never sees the `{{social}}` output.
4. **PASS.** `validateTemplate` "links" check: `ok: true, problems: []` for the built-in and for the `{{social}}` custom
   template. The check judges the rendered email, and the test shows that email contains the tagged website link for both
   audiences, so the allow-list (`isAllowedDigestUrl`, `templates.ts` ≈ 489) accepts it as an ordinary taxscan.in link.
5. **PASS.** A custom template with a hand-written `href="https://www.taxscan.in/"` outside `{{social}}`: rendered as
   `<a href="https://www.taxscan.in/">site</a>` (untagged, exempt through `isSocialUrl`), the checklist "links" check is
   `ok`, and the social row's own website link is still tagged.
6. **PASS.** Existing tests that pinned the hrefs: exactly ONE assertion changed, in `digestLookalike.test.ts` "five links,
   each an icon with alt text…" (it asserted `hrefs == FIVE` and `row not.toMatch(/utm_/)` on the RENDERED row, i.e. that the
   website href had no UTM). It now expects the four plain hrefs plus the tagged website href and 4 `utm_` occurrences; the
   test was renamed to say so. Unchanged and still passing: `SOCIAL_LINKS.map(l => l.href) == FIVE`, the `isSocialUrl`
   allow-list test, the checklist/other-social-link refusal test, the mailto tests. `digestRenderer`, `digestTemplates`,
   `digestOldFormat`, `digestPolish` needed no change (`digestOldFormat` only checks that `data-social="1"` is present).
7. **PASS.** Byte delta for the built-in template (5-story email, Free / Premium), measured by rendering and then swapping
   the tagged href for the old plain one: Free 23,539 B → 23,649 B (**+110 B**); Premium 23,869 B → 23,982 B (**+113 B**).
   The link count is unchanged (the website link was already counted), so the size budget moves by the same amount. The
   worst-case fixture (which already includes the new link): Free html 66,369 B / budget 74,619 B, Premium html 66,801 B /
   budget 75,051 B, against warn 81,920 B and max 92,160 B. No warning.

## Agents run
None. The change is one URL attribute in the email markup (no look, layout or copy change), so I built it directly and did
not hand it to `ui-developer`; say if the planning session wants that rule applied to email-markup changes too.

## Deviations from the brief
- Design doc line: the brief says to add `footer`; its own example (`item3|ad-<id>-slot2|header|footer`) also lists `header`,
  which the doc did not have, so I added both (the pipes are escaped `\|` because it is a table cell).

## Anything worth remembering
1. **The campaign date format is `digest-2026-10-29-free` (`isoDay`, with hyphens), not `digest-20261029-free`.** The
   design-doc line I edited (§4, `renderer.ts` row) still says `utm_campaign=digest-YYYYMMDD-free`, and the brief's
   acceptance 1 says `digest-<that run date>-premium|free`. The code is right and the doc is stale; I did not change it
   (out of scope). A one-word fix for the planning session: `digest-YYYY-MM-DD-free`.
2. No guide, admin-screen or runbook sentence says the footer links carry no UTM (checked `Taxscan-Push-Admin-Guide.html`,
   `admin/src`, `docs/DIGEST_PILOT_RUNBOOK.md`), so no guide edit and no guide version bump. The comment on
   `templateLinks` (`// a fixed footer link: allowed exactly, and no UTM`, renderer ≈ 1221) is still true for a link a
   template author wrote by hand, so I left it.
3. Every render path goes through `renderDigest`, so the Digests/Templates previews and the worst-case checklist render
   show the tagged link too. Only future builds carry it; an already-frozen `DigestSend.html` is untouched.
4. Not verifiable here: that Mailercloud's click-tracking rewrite keeps the UTM query on this link. It is the same
   mechanism as the header link (`utm_content=header`), already live, so I expect no difference; the first real digest
   after release is the check (the website icon click should arrive at taxscan.in with `utm_content=footer`).
5. The build DB names contain hyphens (`taxscan_push_build_digest-footer-website-utm`); `createdb`, `psql` and
   `migrate dev` were all fine with that.

## Clean-up (planning session, after merge)
```sh
git worktree remove ../taxscan-push-worktrees/digest-footer-website-utm
dropdb taxscan_push_build_digest-footer-website-utm; dropdb taxscan_push_build_digest-footer-website-utm_shadow
git branch -D build/digest-footer-website-utm; git push origin --delete build/digest-footer-website-utm
```
