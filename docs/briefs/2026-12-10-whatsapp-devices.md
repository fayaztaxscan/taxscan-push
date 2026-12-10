# Brief: WhatsApp Devices — per-phone posting lists, a WhatsApp ad, and senior repost requests

- **Date / name:** 2026-12-10-whatsapp-devices  →  branch `build/whatsapp-devices`, base `origin/develop`
  (**build AFTER `rename-taxscan-reach` is merged** — both touch `useNavSections.ts` and the guide)
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). UI items go to the `ui-developer` agent.

## Goal
A new Social screen **WhatsApp Devices**. Each of Taxscan's WhatsApp phones (first: **ABD**, **Blue**, **White**) has its own
person and its own list of pushed articles to paste into that phone's many WhatsApp groups, links tagged per device so reads can
be told apart by device. Staff keep one or more **WhatsApp ads**; a device copies "2 articles + ad" in one tap. **Seniors** can
ask chosen devices to post an older article again at a chosen time (this evening, tomorrow morning, Monday morning…).

## Why (owner's words, 10 Dec 2026)
> "We are planning to add few more devices (mobile phones) where we have whatsapp groups in the phone. We identify the reads from
> those devices by the name we have given for those devices. They are 'ABD', 'Blue', 'White'. All mentioned and Premium actually
> got multiple whatsapp groups in those devices. But it is not practical to have separate utm for each group since they are more
> than 500. So we would like to read them by device instead. Unlike Premium group, we do not want to post all articles in other
> devices. Our usual ones should do. But they paste at least 2 articles like we do in premium and then an Ad which is manually
> configured from compose. Sometimes old or a same article that we posted in morning is posted again so that evening readers get
> to see the article."
> "Each device is with separate individuals. So they manage posting in those devices."
> "The repeat posted articles need not be or cannot be pulled from cms … there should be a provision for chiefs or seniors to
> instruct the device managers to post that old article again." "It could be posted again in evening or maybe next morning also
> in case of mondays and sundays."
> Owner chose all planning recommendations ("go with recommendation").

## Scope
**In:**
1. **Devices (ADMIN manages, on the same screen, "Manage devices" panel):** add / rename / deactivate a device: `name` (shown,
   e.g. "ABD") and a `slug` fixed at creation (lowercase a–z0–9-, unique, e.g. `abd`) → UTM campaign `whatsapp-<slug>`. The slug
   never changes after creation (reads history). Assign one or more staff users (ADMIN/PUBLISHER) to a device. Tick per user
   **"can request reposts"**. Devices are created by the admin on screen — nothing seeded.
2. **Device list = every push of the last 48 hours** (the WhatsApp Channel queue's source and row rule — reuse `queue.ts` listing,
   incl. the all-pushes rule, courses/products/pages, Compose "Post to" WhatsApp untick → that push is not listed on devices either),
   newest first, each with its ready post (`*headline*` + blank line + link) tagged
   `taxscan-whatsapp / social / whatsapp-<slug> / <id|slug>` (shared `withSocialUtm`; allowlist-checked like today).
   **Marks are per device** (Posted / Skipped / Undo): ABD posting doesn't tick Blue.
3. **Who sees what:** a user assigned to device(s) opens the screen on their own device (tab per device if several); they may mark
   only their own devices. ADMIN sees every device (device picker) and may mark any, plus a header strip "posted today" count per
   device. A PUBLISHER with no device sees a plain line "No WhatsApp device is linked to your account — ask an admin." Readers never.
4. **WhatsApp ads (ADMIN + PUBLISHER may edit, like Ads/Templates):** a small list of ads: title (internal), text, optional link
   (allowlisted host), optional picture (reuse the Compose picture upload/serving pattern `SocialImage`/`/social-images/:file` if it
   fits; else a sibling). One ad is **Active** at a time (global). The ad's link is tagged per device:
   `whatsapp-<slug>` with `utm_content=ad-<ad id short>`.
5. **Copy buttons per device:** "Copy next 2" (two newest To do, like Premium's), **"Copy 2 + ad"** (the two + a blank line + the
   active ad's text and tagged link), per-row Copy, and on phones **Share** (Web Share; with the ad picture as a file when present
   and supported, else text only). Copy doesn't mark Posted (as today on Premium: the person marks).
6. **Repost requests (seniors = ADMIN + users ticked "can request reposts"):** "Ask to post again" → find the article by headline
   search over captured Campaigns (any age, taxscan.in articles, `articleKey` grouping) **or** paste a taxscan.in article link
   (allowlist + article-path check; headline = the latest captured campaign title for that key, else the senior types one).
   Choose devices (one / several / all active), optional note (≤140 chars), **"post from" time**: quick picks
   **This evening 18:00**, **Tomorrow morning 08:00**, **Monday morning 08:00** (next Monday), or any date-time (IST, not in the past,
   ≤14 days ahead). From that time the article shows **at the top** of each chosen device's list, marked
   "Post again — asked by <name> · <note>", with its own Copy (device UTM, same as a normal row) and Posted / Skipped; it stays
   until that device marks it. Each request is its own record, so the same article can be requested again later (evening, then next
   morning). The requester (and ADMIN) see per-device done / not yet; the requester may cancel an unfinished request.
   "Copy next 2" / "Copy 2 + ad" take due repost requests first, then the newest To do.
7. **Menu:** Social → **WhatsApp Devices** (after WhatsApp Premium Group), `feature: 'whatsappDevices'`.
8. **Audit:** device create/rename/deactivate/assign, requester tick, ad create/edit/activate, repost request create/cancel →
   AuditLog (new enum values), counts/ids only. Posted/Skipped marks are rows, not audit (as on the other WhatsApp lists).
9. **Guide:** a "WhatsApp Devices" section (who sees what, ads, how seniors ask for a repost, UTMs per device); version bump.

**Out (do not build):**
- The WhatsApp Channel and WhatsApp Premium Group screens, their tables, UTMs and behaviour — unchanged (Premium is not a device
  here; repost requests target the new devices only).
- Reads by device in our Reports (needs a CMS feed change — planning asks the CMS separately).
- Any automatic posting (WhatsApp has no group API), any CMS pull for reposts, the Today screen, staff push nudges for devices.
- Per-group UTMs.

## Acceptance tests
1. Migration additive only; new tables (suggested): `WhatsAppDevice`, `WhatsAppDeviceMember` (deviceId, userId, canRequestReposts —
   or a separate requester table; never a new column on `User`), `WhatsAppDevicePost` (deviceId, articleKey/row key, status,
   actedBy, actedAt; unique per device+key), `WhatsAppAd`, `WhatsAppRepostRequest` + `WhatsAppRepostTarget` (per device status).
   None in the R2 backup (like the other WhatsApp tables) — say so in the REPORT.
2. Flag off (`WHATSAPP_DEVICES_ENABLED` unset): routes 404, menu item hidden, boot line `[whatsapp] devices off`.
3. Device list = the channel queue's rows for 48 h; a push unticked for WhatsApp in Compose is absent; links carry
   `utm_campaign=whatsapp-<slug>` and the right `utm_content`; one device's Posted does not change another's list.
4. A PUBLISHER assigned to ABD gets 403 marking Blue; sees only ABD; ADMIN can mark any; unassigned PUBLISHER sees the plain line.
5. Slug validation (format, unique, immutable after create); deactivated device disappears from lists and request targets, history kept.
6. "Copy 2 + ad" text = 2 posts + blank line + active ad text + ad link tagged `whatsapp-<slug>` / `ad-<id>`; no active ad → button
   disabled with a one-line reason; ad link off the allowlist refused at save.
7. Repost: a non-requester PUBLISHER gets 403; past time / >14 days refused; quick picks compute the right IST instants (test
   Saturday → "Monday morning" = Monday 08:00 IST; after 18:00 → "This evening" disabled); before "post from" the row is absent,
   after it is at the top with requester + note; marking on ABD leaves Blue's target open; a second request for the same article
   creates a second row; cancel removes undone targets only.
8. Pasted link: non-taxscan host / non-article path refused; unknown article needs a typed headline.
9. Phones (≤720 px): device list, Copy/Share and the repost dialog usable at 360 px; screenshots in
   `docs/briefs/2026-12-10-whatsapp-devices.shots/`.
10. tsc, lint, new + touched area tests, **full suite** pass.

## Files
- `prisma/schema.prisma` + migration `2026121x…_whatsapp_devices`
- `src/services/whatsapp/devices.ts` (lists, marks, ads, repost requests), `src/services/whatsapp/utm.ts` (`withWhatsAppDeviceUtm`)
- `src/routes/whatsapp.ts` (new `/devices…`, `/ads…`, `/reposts…` endpoints; `requireBearerOrUser`; membership checks server-side)
- `src/lib/env.ts` (`whatsapp.devicesEnabled`), `.env.example`
- `admin/src/views/WhatsAppDevices.vue` (+ components), `admin/src/router.ts`, `admin/src/composables/useNavSections.ts`
- `docs/Taxscan-Push-Admin-Guide.html`
- Tests under `src/__tests__/` (+ admin unit tests if the area has them)

## Constraints
- Flag: `WHATSAPP_DEVICES_ENABLED` default off.
- Migrations: additive only.
- Full suite: yes — schema/migration.
- Docs that ship with it: admin guide section + version bump.
- Every permission check on the server (never only hidden buttons). Post text and links are built on the server, never in the client.
- No reader data, no endpoint, no email address in logs; audit metadata = ids/counts.
- IST for all times shown and for the quick picks (DB stays UTC).

## Context the builder needs
- Reuse: `queue.ts` (row rule, all-pushes, compose skip), `premium.ts` ("Copy next 2", `buildPremiumPostText` shape),
  `postText.ts` (`cleanHeadline`, `articleContentOf`), `social/utm.ts` (`withSocialUtm`), `reports.ts` `articleKey()`
  (old ids 6+ digits; new CMS URLs key by path), `isAllowedPushUrl`, the Ads/Templates screens for edit-list patterns,
  Compose picture upload for the ad picture.
- Roles: ADMIN and PUBLISHER only (`requireBearerOrUser(['ADMIN','PUBLISHER'])`); membership is our new table, not a role.
- Night rule does not apply (nothing is sent by us).
- Devices are phones: the person usually opens the admin on that phone, so the phone layout is the main one.
