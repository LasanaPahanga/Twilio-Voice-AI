# Opal's Switchboard: a voice-first NPC you call on a real phone

> **Call Opal:** `+1 (XXX) XXX-XXXX` *(replace with your Twilio number before submitting)*

Dial the number and a 1947 telephone operator picks up. Somehow your call has crossed wires through time, and it reaches **Opal Finch**, the night operator at the Bellweather Telephone Exchange in the small mill town of Halloway Falls.

Opal is curious about your strange future world, and she's worried about something. Every night at 11:47, line 7 on her switchboard lights up. It's wired to a house that burned down last winter. Earn her trust and she'll tell you more. Help her, and over a few calls you can solve the mystery together.

Opal **remembers you**. Call back and she greets you by name, picks up where you left off, and the story moves forward. The project is built for the hackathon's "a voice agent people want to call back" theme.

Built for the **Twilio Voice AI Hackathon, Track 2: The Voice-First NPC**.

---

## How Twilio powers it

```mermaid
flowchart LR
    Caller((Caller)) <--> Num[Twilio Phone Number]
    Num <--> PV[Programmable Voice]
    PV -- "POST /twiml" --> AC
    PV <--> CR[ConversationRelay<br/>speech to text, TTS voice,<br/>turn-taking, barge-in]
    CR <-- "text over WebSocket /ws" --> AC[Twilio Agent Connect SDK<br/>webhook, signatures,<br/>prompt queue, streaming]
    AC <-- "onMessageReady / onInterrupt<br/>sendStreamingResponse" --> Agent[Character Agent]
    Agent <--> KI[(Knowledge index<br/>lore, BM25)]
    Agent <--> Mem[(Caller memory)]
    Agent <--> St[(Mood and goal state)]
    Agent <-- "streamed tokens" --> LLM[Claude API]
```

1. **Programmable Voice** receives the call and requests `POST /twiml`, served by **[Twilio Agent Connect](https://www.twilio.com/docs/conversations/agent-connect)**. Our `onInboundCallTwiml` hook loads the caller's memory and sets the ConversationRelay greeting, voice, and barge-in settings. Opal speaks the moment the call connects, with no model round trip, and returning callers get a personalised greeting.
2. **ConversationRelay** handles speech recognition, the ElevenLabs voice, turn detection, and interruptions. Agent Connect terminates its WebSocket, validates Twilio signatures, and queues prompts one at a time per call.
3. In Agent Connect's `onMessageReady` callback, the **Character Agent** streams Claude's reply sentence by sentence through `voiceChannel.sendStreamingResponse`, so Opal starts speaking before the full reply has been generated. On barge-in, `onInterrupt` aborts the turn, and `onCallEnded` saves her memory of the caller.

The wiring is in [src/agentConnect/agentConnectApp.ts](src/agentConnect/agentConnectApp.ts). It uses Agent Connect's ConversationRelay-only mode, so you don't need to set up Conversation Orchestrator. A second transport, `TRANSPORT=relay`, speaks the raw ConversationRelay WebSocket protocol directly ([src/relay/](src/relay/)). Both transports drive the same agent.

## What happens on every turn

```mermaid
flowchart LR
    A[Caller text] --> B[Input guard] --> C[Context builder] --> D[Claude, streaming]
    D --> E{Tool?}
    E -- lookup_ledger, max 2 per turn --> D
    E -- no --> F[Output guard] --> G[Sentence streamer] --> H[ConversationRelay TTS]
    F -. after the turn .-> I[State updater: mood, trust, goal]
    J[Interrupt from caller] -. abort and trim history .-> G
```

| Box | File | What it does |
|---|---|---|
| Voice webhook | [src/agentConnect/agentConnectApp.ts](src/agentConnect/agentConnectApp.ts) | Agent Connect's `/twiml` route plus our per-caller greeting. The raw-relay version is [src/server.ts](src/server.ts). |
| Session manager | [src/session/CallSession.ts](src/session/CallSession.ts) | One call from setup to hang-up: caller memory, silence nudges, wrap-up. |
| Input guard | [src/guards/inputGuard.ts](src/guards/inputGuard.ts) | Catches prompt injection and abuse with regexes and answers in character, with no model call. Hangs up after three abusive lines. |
| Context builder | [src/agent/ContextBuilder.ts](src/agent/ContextBuilder.ts) | A frozen, cached persona prompt, the spoken history, and a fresh private **call-state note** each turn (mood, trust, what Opal may reveal, retrieved lore). |
| LLM | [src/llm/ClaudeLlm.ts](src/llm/ClaudeLlm.ts) | Claude, streamed at low effort for latency, with server-side refusal fallbacks so a decline doesn't leave dead air. |
| Tool runner | [src/agent/tools.ts](src/agent/tools.ts) | `lookup_ledger` searches the lore and `end_call` hangs up with a farewell. At most two tool calls per turn, and an in-character filler line ("Hold the line, hon...") covers each lookup. |
| Output guard | [src/guards/outputGuard.ts](src/guards/outputGuard.ts) | Strips markdown, emoji, and stage directions, replaces any "As an AI..." line with an in-character one, and caps replies at four sentences. |
| Sentence streamer | [src/streaming/SentenceStreamer.ts](src/streaming/SentenceStreamer.ts) | Sends the first clause early, then whole sentences, without splitting on "Mr." or "Dr.". |
| Interruption handler | [src/agent/CharacterAgent.ts](src/agent/CharacterAgent.ts) | On barge-in it aborts the stream and trims the stored reply to what the caller actually heard (`utteranceUntilInterrupt`). |
| State updater | [src/agent/StateUpdater.ts](src/agent/StateUpdater.ts) | Runs in the background after each turn, off the caller's critical path. Uses structured output to update mood, trust, caller name, and facts. |
| Knowledge index | [src/knowledge/KnowledgeIndex.ts](src/knowledge/KnowledgeIndex.ts) | BM25 over the lore files. Runs in-process in under a millisecond and needs no embedding service. |
| Call end | [src/session/CallEnd.ts](src/session/CallEnd.ts) | Transcript log with speed data, a short summary of the call, and caller memory for next time. |
| Caller memory | [src/memory/CallerMemoryStore.ts](src/memory/CallerMemoryStore.ts) | One JSON file per caller, keyed by a salted hash. Raw phone numbers are never stored. |
| Call guard | [src/guard/CallGuard.ts](src/guard/CallGuard.ts) | Budget protection: per-caller daily limit, concurrent and daily caps, per-IP token limit. The session also enforces a maximum call length. |
| Browser calling | [src/web/browserCalling.ts](src/web/browserCalling.ts), [src/web/callPage.ts](src/web/callPage.ts) | The "Ring the Exchange" web page, the Voice JavaScript SDK bundle, and short-lived access tokens. |

### Design choices worth knowing

- **Latency first.** The greeting is pure TwiML. Replies stream sentence by sentence, with the first clause released early. Claude runs at `effort: low`. Lore retrieval is local. State updates and summaries happen after the caller has already heard the reply.
- **The story spans several calls.** Trust can rise by at most 5 points per call (`MAX_TRUST_GAIN_PER_CALL`), and the finale needs trust 9. Solving the mystery therefore takes at least two calls, which gives callers a reason to call back. Set it to 10 for a one-call demo.
- **History only holds what was really said.** The model sees what the caller actually heard, not text that was cut off by an interruption.
- **The caller can't forge the private state note.** It goes in as a system message, never inside the caller's turn.
- **Persona as data.** Everything about Opal lives in [personas/opal/](personas/opal/): persona, rules, greetings, fillers, goal stages, and lore. Add a folder and set `PERSONA=<name>` to create a new character.

---

## Run it yourself

**You need:** Node 22.13+, a Twilio account with a voice-capable number and an API key, a Claude API credential, and a tunnel such as [ngrok](https://ngrok.com).

```bash
npm install
cp .env.example .env      # then fill it in
ant auth login            # or set ANTHROPIC_API_KEY in .env
```

1. Start a tunnel: `ngrok http 8080`. Put its host (no `https://`) in `PUBLIC_HOST`.
2. Fill in `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY`, `TWILIO_API_SECRET` (Console > Account > API keys & tokens) and `TWILIO_PHONE_NUMBER`. Agent Connect rejects calls to any number not listed there. Webhook and WebSocket signatures are both verified.
3. `npm start`
4. In the Twilio Console, open your phone number and under **A call comes in** set the webhook to `https://<PUBLIC_HOST>/twiml` (HTTP POST).
5. Call the number.

With `TRANSPORT=relay` you only need `TWILIO_AUTH_TOKEN`, and the webhook is `https://<PUBLIC_HOST>/voice` instead.

### Call Opal from a browser

The server serves a "Ring the Exchange" page at `https://<PUBLIC_HOST>/`. It uses the [Twilio Voice JavaScript SDK](https://www.twilio.com/docs/voice/sdks/javascript), so anyone with a microphone can call Opal without a phone. Browser calls cost less than phone calls, and judges can use the same link.

1. In the Console, open **Voice > TwiML > TwiML Apps** and create an app. Set its **Voice Request URL** to `https://<PUBLIC_HOST>/twiml` (HTTP POST).
2. Put the app's SID (`AP...`) in `TWILIO_TWIML_APP_SID`. The page uses the API key and secret you already set.
3. Restart and open `https://<PUBLIC_HOST>/`.

Each browser gets a random anonymous caller ID kept in local storage, so Opal remembers returning browser callers too. Without `TWILIO_TWIML_APP_SID`, the page shows the dial-in number only.

### Budget protection

A public demo number can be abused. These limits make sure one caller can't drain your Twilio credit:

| Variable | Default | What it does |
|---|---|---|
| `MAX_CALL_SECONDS` | `600` | Opal says goodnight and hangs up when a call reaches this length |
| `MAX_CALLS_PER_CALLER_PER_DAY` | `10` | Later calls from the same number or browser hear a short "off shift" line and are hung up |
| `MAX_CONCURRENT_CALLS` | `5` | Calls beyond this get a busy signal |
| `MAX_CALLS_PER_DAY` | `150` | Total daily calls, after which every call gets a busy signal |
| `TOKENS_PER_IP_PER_HOUR` | `10` | Browser call tokens per IP address per hour |

Turned-away calls are rejected before ConversationRelay starts, so they cost almost nothing. Days reset at midnight UTC. Webhook and WebSocket signatures are still checked on every call.

**No phone handy?** `npm run chat` talks to Opal in the terminal using the same agent, guards, and memory. Use `npm run chat -- --from +15550100` and `/bye` to test returning-caller memory.

### Configuration

| Variable | Default | Notes |
|---|---|---|
| `TRANSPORT` | `agent-connect` | `agent-connect` (Twilio Agent Connect SDK) or `relay` (raw ConversationRelay) |
| `TAC_ANALYTICS_DISABLED` | `false` | `true` stops Agent Connect's anonymous usage analytics |
| `LLM_MODEL` | `claude-opus-5-5` | Any Claude model ID |
| `LLM_EFFORT` | `low` | `low` / `medium` / `high`. Lower gives faster replies. |
| `LLM_FAST_MODE` | `false` | Claude fast mode: faster output at premium pricing |
| `TTS_VOICE` | provider default | ConversationRelay `voice`, e.g. an ElevenLabs voice ID |
| `MAX_TRUST_GAIN_PER_CALL` | `5` | `10` lets the whole mystery finish in one call |
| `SILENCE_NUDGE_SEC` | `10` | Opal checks in after silence and hangs up after the third nudge |
| `PERSONA` | `opal` | Folder name under `personas/` |

## Tests

```bash
npm test          # 60 offline tests: guards, streamer, retrieval, memory, agent turn loop,
                  # interruptions, tool limits, call limits, browser calling, and
                  # end-to-end socket tests for both the Agent Connect server and
                  # the raw ConversationRelay server
npm run harness   # live-model harness: in character, facts, speed (calls the Claude API)
```

The harness runs scripted callers against the real model. It checks that Opal never admits to being an AI, knows her town (sheriff, 1947 World Series), doesn't know about events after 1947, keeps her secret at low trust, and hangs up on goodbye. It then prints median and p90 time to first audio.

Every call also writes `data/transcripts/*.json` with per-turn `firstTokenMs`, `firstAudioMs`, and `totalMs`.

## License

[MIT](LICENSE)
