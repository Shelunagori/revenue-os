import { randomUUID } from 'node:crypto';

export interface PlaceCall {
  to: string;
  answerUrl: string;
  statusUrl: string;
  /** Answering-machine detection: voicemail is detected and we hang up (user decision 4). */
  machineDetection: boolean;
}

export interface VoiceProvider {
  readonly name: 'simulated' | 'twilio';
  placeCall(p: PlaceCall): Promise<{ callSid: string }>;
}

/** The simulator UI plays the callee (answer / voicemail / speak) through the same core. */
export class SimulatedVoiceProvider implements VoiceProvider {
  readonly name = 'simulated' as const;
  async placeCall(_p: PlaceCall) {
    return { callSid: `SIMCA${randomUUID().replace(/-/g, '')}` };
  }
}

export class TwilioVoiceProvider implements VoiceProvider {
  readonly name = 'twilio' as const;
  constructor(
    private readonly accountSid: string,
    private readonly authToken: string,
    private readonly from: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async placeCall(p: PlaceCall) {
    const form = new URLSearchParams({
      To: p.to,
      From: this.from,
      Url: p.answerUrl,
      StatusCallback: p.statusUrl,
    });
    form.append('StatusCallbackEvent', 'completed');
    if (p.machineDetection) form.set('MachineDetection', 'Enable');
    const res = await this.fetchFn(
      `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Calls.json`,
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
    if (!res.ok) throw new Error(`twilio call failed: ${res.status}`);
    const body = (await res.json()) as { sid?: string };
    if (!body.sid) throw new Error('twilio returned no call sid');
    return { callSid: body.sid };
  }
}
