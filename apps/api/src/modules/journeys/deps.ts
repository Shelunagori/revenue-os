import type { Env } from '../../env.js';
import type { SmsProvider } from '../messaging/providers.js';
import type { ShopifyClient } from '../shopify/client.js';
import type { LlmProvider } from '../llm/providers.js';
import type { VoiceProvider } from '../voice/providers.js';

export interface JourneyDeps {
  env: Env;
  shopify: ShopifyClient;
  simulated: SmsProvider;
  /** null when Twilio isn't configured: every tenant is simulated. */
  twilio: SmsProvider | null;
  llm: LlmProvider;
  voice: { simulated: VoiceProvider; twilio: VoiceProvider | null };
}
