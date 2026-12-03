# Build session — standing rules

You are the **build session**. A planning session (talking with the owner) writes one brief per change in
`docs/briefs/<date>-<name>.md`. You build exactly what that brief says, test it, write a REPORT, push your
own branch and stop. This file is edited only by the planning session; if a rule here seems wrong, say so in
your REPORT — do not change it.

## Never
- Never edit the project record: `CLAUDE.md`, `NEXT_STEP.md`, `KNOWN_ISSUES.md`, the memory directory
  (`~/.claude/projects/-Users-bestdoc-Documents-taxscan-push/memory/`), or anything in `docs/briefs/` except
  your own `.REPORT.md`.
- Never commit to, merge into, rebase or push `main` or `develop`. Never open or merge a PR.
- Never touch production: no `railway` command of any kind, no request to `push.taxscan.in` that writes, no
  Mailercloud / ElasticEmail / GA / Search Console / R2 call with a real key.
- Never use the main checkout (`/Users/bestdoc/Documents/taxscan-push`) or its `.env`, `ga-service-account.json`,
  or its databases (`taxscan_push_dev`, `taxscan_push_shadow`). Those belong to the planning session.
- Never `git stash pop/apply/drop`. The stash is shared by every worktree, and `stash@{0}` is the owner's paused
  CMS-importer work. If a brief needs it, the brief will say exactly how.
- Never build more than the brief asks. A useful extra goes in the REPORT as a suggestion, not in the code.

## 1. Set up (once per brief)
`<name>` = the brief's file name without the date and `.md`.

```sh
cd /Users/bestdoc/Documents/taxscan-push
git fetch origin
git worktree add -b build/<name> ../taxscan-push-worktrees/<name> origin/develop
cd ../taxscan-push-worktrees/<name>
createdb taxscan_push_build_<name>
createdb taxscan_push_build_<name>_shadow
```

The base is **`origin/develop`** (integration branch; holds unreleased work), unless the brief names another.
Production is `main`; you never touch it.

Write a **minimal** `.env` in the worktree (it's gitignored). No real provider keys, ever:

```
NODE_ENV=development
DATABASE_URL=postgresql://bestdoc@localhost:5432/taxscan_push_build_<name>
SHADOW_DATABASE_URL=postgresql://bestdoc@localhost:5432/taxscan_push_build_<name>_shadow
ADMIN_TOKEN=test-admin-token
SESSION_COOKIE_SECRET=test-session-cookie-secret-must-be-at-least-32-chars-long
VAPID_SUBJECT=mailto:dev@example.com
SEND_MODE=dry
```

(The DB user must be in the URL on this Mac; without it `prisma migrate dev` fails with P1010.)

Then add fresh dev VAPID keys (`npm run gen:vapid`, paste the two lines in), and:

```sh
npm ci --no-audit --no-fund
npx prisma generate
npx prisma migrate dev        # applies every migration to the empty build DB
```

(`prisma migrate deploy` is blocked by the auto-mode classifier even locally. Use `migrate dev`, and for a new
migration use `migrate dev --name <x>`.) If the brief touches the admin SPA, or you will run the FULL suite (`adminLoginFeatures` imports admin/src), also run `cd admin && npm ci`.
There is no Redis in this project.

## 2. Machine (owner's standing rule)
This 4-core / 8 GB Mac is shared with the planning session. **At most two agents/programs run at once, together using no
more than half the machine.** That means:
- Run heavy commands under `nice` (`nice -n 10 npx jest …`). Jest is already capped at `maxWorkers: 2`.
- Run one test run, one dev server and one browser at a time, never two together.
- Use at most one subagent at a time (project roles are in `.claude/agents/`: backend-developer, ui-developer,
  qa-verifier, …). The planning session does not run the full suite, so the build owns the heavy job.
- **UI items in a brief go to the `ui-developer` agent** (owner, 30 Oct): any admin screen (`admin/src`), the reader
  soft prompt (`public/taxscan-push.js`) or the digest email's look. Backend parts stay with `backend-developer`. Still
  one subagent at a time; the UI part's real-browser check (desktop AND 375 px) is part of its job.

## 3. Build
- Follow the project's conventions in `CLAUDE.md` (read it; don't edit it). Behaviour changes go behind a
  flag that defaults off, unless the brief says otherwise.
- Write tests as you go. Match the surrounding code's style, naming and comment density.
- Docs that ship with the code (the admin guide when a screen changes, a design doc's "Built" note, the
  runbook) are part of the build **only if the brief lists them**.
- **If the brief doesn't match the code** (a file isn't where it says, an assumption is false, the acceptance
  test can't pass as written): stop. Commit nothing half-done. Write the REPORT explaining the mismatch, push it,
  and stop.

## 4. Verify
- `npx tsc -p tsconfig.json --noEmit`, `npm run lint`, the new tests, then **every test file for the area you touched**
  (e.g. all `digest*` tests for a digest change), under `nice`. Run `npm run build:admin` only if the SPA changed.
- **No full suite per build** (owner's standing rule, 2 Nov 2026). The full suite runs once per release (§6).
  **Exception — run the full suite once anyway** when the brief says `Full suite: yes`, or the change touches a shared
  foundation: the Prisma schema / a migration, auth / sessions / roles, the push send path or pacer
  (`send.ts`, `pacer.ts`, `executeCampaign`), config / env loading, or the admin's shared `useApi`. Say which applied.
- Every acceptance test in the brief must pass, or be marked FAILED in the REPORT with its output.
- **Never run the same test file in two jest processes against one database** (2 Nov): files share a cleanup prefix and
  delete each other's rows, which looks like a flake. For a stress run, loop the file in ONE process beside a full suite of the OTHER files.
- Known flaky tests (re-run the file alone before calling it a failure, and say you did): eventRetention "lifetime
  totals" under parallel workers; cmsEvents (log line); cmsNoticesDoor "30 an hour" (200 instead of 429);
  digestRetention "EmailEvent fold" (expected 2, got 0 — counts all EmailSuppression rows in the shared DB); surfacesBackfill "surface=news…" (expected `running`, got `done` — timing, 3 Dec). The AudienceMember/CmsAccount suites are serialised by an
  advisory lock since 12 Nov (`jest.environment.js`), so a failure there is real until shown otherwise.
  **Since 27 Nov (brief test-port-loopback) every test server binds 127.0.0.1** (`src/__tests__/setup.ts`), so an
  unexpected 404 in a route test is REAL — the old 404 family (socialComposeSkip #10, telegramWorker, socialPause,
  whatsAppAllPushes, facebookWorker, digestScreen) is off this list.

## 5. Finish
1. **One code commit** on `build/<name>`, message `<type>(<area>): <what> (brief <date>-<name>)`, ending with
   the attribution line from the session's system reminder.
2. Write `docs/briefs/<date>-<name>.REPORT.md` and commit it as a **second** commit, `report: <name>`:
   - Commit hash of the code commit; branch name.
   - Files changed (one line each, what and why).
   - Migrations added (name + what they do; additive or not).
   - Flags/env added (name, default).
   - Test result lines, copied verbatim: tsc, lint, new tests, area tests, and the full suite only if it ran (`Tests: N passed, N total`).
   - Each acceptance test → PASS / FAILED (+ output).
   - Agents run (role, what for).
   - Deviations from the brief, and why.
   - Anything worth remembering (traps, surprises, facts about the code). Planning decides what becomes record.
   - Clean-up commands (below).
3. `git push -u origin build/<name>`. Then **stop**, and tell the owner: `REPORT ready: <name>`.

Clean-up (the planning session runs this after merging; you just list it):
```sh
git worktree remove ../taxscan-push-worktrees/<name>
dropdb taxscan_push_build_<name>; dropdb taxscan_push_build_<name>_shadow
git branch -D build/<name>; git push origin --delete build/<name>
```

## 6. Release check (owner's standing rule, 2 Nov 2026; on GitHub Actions since the brief 2026-12-03-github-ci)
Production moves at most **twice a day: ~13:00 IST (lunch) and ~18:00 IST (evening)**, clear of the digest window
(07:45–10:00 IST since 12 Nov: run 07:45, build 08:00, send 09:00, reminder 10:00), quiet hours and the 02:20 backup.
Before each release the owner or the planner tells this session `Release check` (no brief), naming a `develop` hash.
**A Release check is the CI run (`.github/workflows/ci.yml`: tsc, lint, `build:admin`, the full jest suite against a
throwaway Postgres 18) for that exact commit having passed.** The full suite no longer has to run on this Mac.
1. Fetch, and make sure the hash asked for is what `origin/develop` points at: `git fetch origin && git rev-parse origin/develop`.
2. Find the run. Every push to `develop` starts one by itself:
   `gh run list --workflow ci.yml --branch develop --commit <full hash> --json databaseId,status,conclusion,headSha`.
   If there is none (or it was cancelled by a newer push you did not expect), start one: `gh workflow run ci.yml --ref develop`,
   then list again. (A manual dispatch works only once `ci.yml` exists on `main`: until the first release that carries it,
   GitHub answers `HTTP 404: workflow ci.yml not found on the default branch`. The push-triggered run does not have that
   limit, so rely on it, or on the run of the `develop` → `main` pull request.) Never test a different commit than the one asked for: check `headSha` equals the hash.
3. `gh run watch <id> --exit-status` (about 5–10 min). Read the totals from the run's job summary or
   `gh run view <id> --log | grep -E "Tests: +[0-9]+"`.
4. Tell the planner/owner, verbatim:
   `RELEASE CHECK <passed|FAILED>: develop <short hash> — CI run <id>, Tests: N passed, N total`
   (tsc, lint and the admin build are steps of the same run: a green run means all three passed). On failure: the failing
   test names + the first error lines from `gh run view <id> --log-failed`.
5. **A failure in the §4 known-flaky list:** re-run the failed job once (`gh run rerun <id> --failed`), and report both runs
   (ids and results). Any other failure is real until shown otherwise.
6. Commit nothing. There is no worktree or database to clean up.

**Fallback — only when GitHub Actions is down or `gh` is not signed in, or to reproduce a failure that only happens on CI:**
the old local check. A fresh worktree off `origin/develop` (`../taxscan-push-worktrees/release`) with its own DB
`taxscan_push_build_release` (+ `_shadow`) and the minimal `.env` (§1; also `cd admin && npm ci`); migrate it;
`npx tsc -p tsconfig.json --noEmit`, `npm run lint`, `npm run build:admin`, then the full suite once under `nice`
(a known-flaky test may be re-run alone, say so); commit nothing; report with the same line but `local full run` instead of
`CI run <id>`; then remove the worktree and drop both release DBs. Say in the reply why the fallback was used.

Planning opens the `develop` → `main` PR only for the hash that passed, and only on the owner's yes. An urgent fix may
go outside the two windows when the owner says so; it still gets a release check.

**Builds are unchanged by this:** §4 still applies (tsc, lint, new tests, the area's tests; no full suite per build unless the
brief says `Full suite: yes` or a shared foundation is touched). A build that needs a full suite may use a GitHub run of its
own branch only when its brief allows pushing and dispatching that branch (this brief did); otherwise run it locally as before.
