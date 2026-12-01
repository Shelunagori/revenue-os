import type { Env } from '../../env.js';
import type { SmsProvider } from '../messaging/providers.js';
import type { ShopifyClient } from '../shopify/client.js';

export interface JourneyDeps {
  env: Env;
  shopify: ShopifyClient;
  simulated: SmsProvider;
  /** null when Twilio isn't configured: every tenant is simulated. */
  twilio: SmsProvider | null;
}
