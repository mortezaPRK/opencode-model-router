# Real Copilot login through an alias

Run on 2026-12-23 with this plugin at `8e9150b` and the patched OpenCode at `a9d562a524`. One session on one alias, variant
`high`, with three targets: `github-copilot/claude-haiku-5.5` (Anthropic messages), `github-copilot/gpt-6-luna` (OpenAI
responses) and a fake local OpenAI responses provider standing in for ChatGPT. A test plugin blocked targets with a local 429. Each step ran in
a new process, so cooldowns and session choices started empty.

| Step | Blocked | Served by | Real requests |
|---|---|---|---|
| 1. Read a file with a tool and answer | none | Claude | 2 |
| 2. Ask again | Claude | GPT | 1 |
| 3. Ask again | Claude, GPT | fake provider | 0 |
| 4. Ask again | none | Claude | 1 |

Every step gave the right answer. Four real requests in total, all answered with 200, for $0.0011.

- **Login and headers:** both Copilot targets went to the account's Copilot host with Copilot's own headers
  (`openai-intent`, `x-initiator`, `x-github-api-version`, `x-interaction-id`, `x-interaction-type`). `x-initiator` was
  `user` for a prompt and `agent` after a tool result.
- **`servedBy`** was `github-copilot` or `fake`, matching the target, on every request, response and retry hook.
- **Nothing crossed over:** the fake provider got its own dummy key, and no Copilot token, Copilot header or signature.
- **History:** Claude accepted its own signed reasoning again in step 4, with GPT's and the fake's answers as plain text.
  GPT accepted Claude's tool call and never saw Claude's signature. Its own encrypted reasoning was prepared for replay
  in step 3, but that request was blocked, so Copilot accepting it is untested.
- **Records:** each message names its hidden target, such as `test@github-copilot/gpt-6-luna`, and the session keeps
  `alias/test`. Tokens are recorded per message. The cost is what Copilot reports, not the list price.

## Different from the fake providers

- Copilot's response item IDs are long and have no `rs_` or `msg_` prefix. OpenCode doesn't send such IDs back, only the
  encrypted reasoning.
- GPT's reasoning had no readable summary, only encrypted content.
- Claude's prompt cache survived the detour: step 4 read 4,298 tokens from it.

## Not covered

The ChatGPT login (token refresh, its headers, its endpoint and WebSocket), real rate limits and outages, compaction,
images, and long sessions.