# ADR-0024: AI voice on Twilio turn-based speech (and when to move to streaming)

- Status: Accepted (Phase 4, user decision: option A)

## Decision

The AI call is a sequence of plain HTTP webhooks:

1. Dialer → Twilio `Calls.json` with **answering-machine detection** (`MachineDetection=Enable`).
2. `/voice/answer`: a machine (`AnsweredBy=machine_*`/`fax`) gets `<Hangup/>`, **no voicemail is ever left** (user decision 4). A human gets `<Gather input="speech">` wrapping the **fixed disclosure** ("an automated assistant calling on behalf of {store}… may be transcribed").
3. `/voice/turn`: Twilio sends `SpeechResult` → agent decides → `<Say>` in a new `<Gather>`, or `<Say>…</Say><Hangup/>` on a final action.
4. `/voice/status`: terminal status (completed / no-answer / busy / failed).

Every webhook carries our `callId` and is verified with `X-Twilio-Signature`. One transport-agnostic core (`onAnswered`, `onSpeech`, `onCallStatus`) serves Twilio and the dashboard simulator alike.

## Why turn-based now

- Works on **Render free** (stateless HTTP, survives sleeps between calls; no long-lived sockets).
- Twilio does STT and TTS, so no audio pipeline, VAD or codec work in our process.
- Easy to test: each turn is a request/response; transcripts are exact.
- Cost: only Twilio trial credit.

## Known limits

- **Latency** ~1.5–3 s per turn (STT end-of-speech + LLM + TTS start). The LLM call has a hard 6 s timeout and a fallback, because Twilio waits ~15 s for the webhook.
- **No barge-in**: the customer can't interrupt the agent mid-sentence.
- Speech recognition and voice quality are Twilio's defaults (`VOICE_LANGUAGE`, `VOICE_TTS`).

## Move to streaming (option B: ConversationRelay or Media Streams + own STT/TTS) when ANY of:

1. **Conversion data shows latency hurts**: p50 turn latency > 2.5 s, or hang-ups during agent silence measurably above human-closer calls.
2. **Barge-in / natural turn-taking** is needed (longer, negotiation-style calls).
3. **Multilingual at scale** with per-language voice quality Twilio `<Say>` can't match.
4. **Volume**: enough calls that per-minute STT/TTS pricing or custom voices pay off.
5. **Infra allows it**: an always-on worker with websockets (a paid Render instance or similar). Streaming on a sleeping free instance would drop calls.

Migration path: keep `onAnswered`/`onSpeech` as the domain core. A streaming adapter feeds it final transcripts and plays back the replies, so the guardrails, consent and outcomes stay identical.
