import { randomUUID } from 'node:crypto';

export interface OutgoingSms {
  to: string;
  body: string;
  statusCallback?: string;
}

export interface SmsProvider {
  readonly name: 'simulated' | 'twilio';
  send(m: OutgoingSms): Promise<{ providerMessageId: string }>;
}

/** Same flow as real mode, no network: messages are "delivered" instantly and shown in the UI. */
export class SimulatedSmsProvider implements SmsProvider {
  readonly name = 'simulated' as const;
  async send(_m: OutgoingSms) {
    return { providerMessageId: `SIM${randomUUID().replace(/-/g, '')}` };
  }
}

export class TwilioSmsProvider implements SmsProvider {
  readonly name = 'twilio' as const;
  constructor(
    private readonly accountSid: string,
    private readonly authToken: string,
    private readonly from: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async send(m: OutgoingSms) {
    const form = new URLSearchParams({ To: m.to, From: this.from, Body: m.body });
    if (m.statusCallback) form.set('StatusCallback', m.statusCallback);
    const res = await this.fetchFn(
      `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) throw new Error(`twilio send failed: ${res.status}`);
    const body = (await res.json()) as { sid?: string };
    if (!body.sid) throw new Error('twilio returned no sid');
    return { providerMessageId: body.sid };
  }
}
