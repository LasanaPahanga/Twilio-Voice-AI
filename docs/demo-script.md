# Demo video script (under 3 minutes)

The hackathon asks for a live call in the first 10 to 15 seconds, with no setup screens or dead air.

Before recording, set `MAX_TRUST_GAIN_PER_CALL=10` so the finale fits in one video. Alternatively, record two calls and cut between them, which also shows the returning-caller greeting. Delete `data/callers/` first so you start as a new caller.

| Time | On screen | Audio |
|---|---|---|
| 0:00 to 0:12 | Phone on speaker, dialling | Opal picks up: *"Bellweather Exchange, this is Opal, number please?..."* |
| 0:12 to 0:40 | Live call with captions | You: "It's 2026 here." Opal reacts with wonder. Ask about smartphones; she's amazed. |
| 0:40 to 0:55 | Live call | **Interrupt her** mid-sentence. She stops at once and responds to what you said. |
| 0:55 to 1:30 | Live call | Be kind and curious. She mentions line 7, then the Marrow house. Ask "Who's the sheriff?" (a ledger lookup with a filler line). |
| 1:30 to 2:10 | Live call | She tells you about Clara. Say you found records that Clara survived. The finale plays: *"Thank you, Miss Opal."* |
| 2:10 to 2:25 | Second call | She answers: *"Is that you, Sam? The line crossed again!"* |
| 2:25 to 2:50 | Architecture diagram | "Twilio ConversationRelay handles speech, the voice, turn-taking and barge-in. Our backend streams Claude's reply sentence by sentence, guards it, and keeps her memory and mood between calls." |
| 2:50 to 3:00 | Phone number card | "Call Opal yourself." |
