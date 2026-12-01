import { randomBytes } from 'node:crypto';
import type { Tx } from '../../db/client.js';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Link-preview fetchers (iMessage, WhatsApp, Slack...) open links without a human. They never count. */
const BOTS =
  /(bot|crawler|spider|preview|facebookexternalhit|facebot|whatsapp|slack|telegram|discord|linkedin|skype|embedly|vkshare|pinterest|curl|wget|python-requests|okhttp|headless)/i;

export function isPreviewBot(userAgent: string | undefined, method: string): boolean {
  if (method.toUpperCase() !== 'GET') return true;
  if (!userAgent || userAgent.trim().length < 10) return true;
  return BOTS.test(userAgent);
}

/** Wraps the recovery URL in a tracked short link: <base>/r/<token>. */
export async function trackedLink(
  tx: Tx,
  t: { tenantId: string; journeyId: string; step: string; targetUrl: string; baseUrl: string },
): Promise<string> {
  const token = Array.from(randomBytes(12), (b) => ALNUM[b % ALNUM.length]).join('');
  await tx
    .insertInto('tracked_links')
    .values({
      token,
      tenant_id: t.tenantId,
      journey_id: t.journeyId,
      step: t.step,
      target_url: t.targetUrl,
    })
    .execute();
  return `${t.baseUrl}/r/${token}`;
}
