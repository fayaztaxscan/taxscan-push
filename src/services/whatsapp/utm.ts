import { withSocialUtm } from '../social/utm';

/**
 * UTMs for links posted to the WhatsApp channel (brief 2026-11-02-whatsapp-channel-queue). One place for the constants.
 *
 * - `medium=whatsapp` (owner + CMS ruling, 10 Dec 2026): the CMS counts a visit as WhatsApp only when its source or medium is exactly
 *   `whatsapp`; with `social` it filed our WhatsApp visits as Social. Every WhatsApp list (channel, premium, devices) uses this one constant.
 * - `source=taxscan-whatsapp` (house pattern `taxscan-<channel>`, like `taxscan-push` / `taxscan-digest`) separates our
 *   channel from readers forwarding links in their own chats, which arrive as `whatsapp` / `l.wl.co` referrals.
 */
export const WA_UTM_SOURCE = 'taxscan-whatsapp';
export const WA_UTM_MEDIUM = 'whatsapp';
export const WA_UTM_CAMPAIGN = 'whatsapp-channel';
/** The "Premium group" list's campaign (brief 2026-12-03-whatsapp-premium-group): same source and medium, so GA4 can split the two lists. */
export const WA_PREMIUM_UTM_CAMPAIGN = 'whatsapp-premium';

/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices): the links a device posts carry `utm_campaign=whatsapp-<slug>` so reads can be told apart
 * by phone. Source and medium are the same as the other WhatsApp lists (`WA_UTM_SOURCE`, `WA_UTM_MEDIUM`).
 */
export const waDeviceCampaign = (slug: string): string => `whatsapp-${slug}`;

/** The URL with the device's UTMs SET (never duplicated): `taxscan-whatsapp / whatsapp / whatsapp-<slug> / <content>`. */
export function withWhatsAppDeviceUtm(url: string, slug: string, content: string): string {
  return withSocialUtm(url, { source: WA_UTM_SOURCE, medium: WA_UTM_MEDIUM, campaign: waDeviceCampaign(slug), content });
}

/**
 * The article URL with our UTMs SET, never duplicated (the shared helper does it; WhatsApp and LinkedIn build links the
 * same way). `content` is `utm_content`: the trailing taxscan id, else the slug.
 */
export function withWhatsAppUtm(url: string, content: string): string {
  return withSocialUtm(url, { source: WA_UTM_SOURCE, medium: WA_UTM_MEDIUM, campaign: WA_UTM_CAMPAIGN, content });
}

/** The same, for a post in the paid readers' WhatsApp groups: `utm_campaign=whatsapp-premium`. */
export function withWhatsAppPremiumUtm(url: string, content: string): string {
  return withSocialUtm(url, { source: WA_UTM_SOURCE, medium: WA_UTM_MEDIUM, campaign: WA_PREMIUM_UTM_CAMPAIGN, content });
}
