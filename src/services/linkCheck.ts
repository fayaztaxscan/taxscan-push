import { env } from '../lib/env';
import { isUrlDeadDefault } from './pacer';

export type LinkCheckDeps = {
  /** Override env.linkCheck.enabled. */
  linkCheck?: boolean;
  /** Override the "page is gone" check (tests). */
  isUrlDead?: (url: string) => Promise<boolean>;
};

/**
 * "Is this page gone?" for the doors a person or a schedule sends through (Compose, the sweeper, Push now). Behind LINK_CHECK_ENABLED.
 * FAIL-OPEN like `isUrlDeadDefault`: only a 404 / 410 is dead; a timeout, a network error, any other status or a check that throws is not.
 */
export async function isPageGone(url: string, deps: LinkCheckDeps = {}): Promise<boolean> {
  if (!(deps.linkCheck ?? env.linkCheck.enabled)) return false;
  const isDead = deps.isUrlDead ?? ((u: string) => isUrlDeadDefault(u, env.linkCheck.timeoutMs));
  return isDead(url).catch(() => false);
}
