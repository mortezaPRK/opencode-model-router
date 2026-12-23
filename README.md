# opencode-model-router

An OpenCode V2 plugin that adds an `alias` provider. Pick `alias/smart` once, and each session is served by one of
several real models, moving to the next when one fails. Every target keeps its own provider's login, headers and
protocol.

## Status

**Experimental. Needs a patched OpenCode.** Targets carry `experimental.providerOverride: { id }`, which released
OpenCode ignores, so without the core patch a target can't use its real provider's login. It is only set in
`targetFields` in `src/models.ts`.

Each target is a hidden model such as `alias/opus@github-copilot/claude-opus-5.6`, copied from the real one. Session
history records that ID.

Tested with a real Copilot login: [docs/copilot-login-test.md](docs/copilot-login-test.md). ChatGPT is untested.

Background: [docs/opencode-model-alias-findings.md](docs/opencode-model-alias-findings.md). Its verdict on routes A and
B is superseded by this design.

## Config

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-model-router",
      "options": {
        "cooldown": 60, // seconds a failed target is skipped by new sessions; default 60
        "models": {
          // 1. Explicit targets, in order
          "smart": {
            "targets": ["github-copilot/claude-opus-5.6", "openai/gpt-6.3-astra"],
            "strategy": "fallback", // default
          },
          // 2. One model from whichever connected provider has it
          "opus": {
            "match": "claude-opus-5.6",
            "providers": ["github-copilot", "openrouter"], // optional: only these, in this order
            "strategy": "balance",
          },
        },
      },
    },
  ],
}
```

These appear as `alias/smart` and `alias/opus`. `name` sets a display name. Without `providers`, every connected
provider counts, including ones that bill per token.

`match` can be a list, such as `["claude-opus-5.6", "claude-opus-5.5"]`. That is the only way to mix versions, and it
is in order of preference for `fallback`.

## Behaviour

- **Strategy:** `fallback` gives a new session the first target that isn't cooling down, `balance` a random one.
- **Sessions stay put.** A session keeps its target until its own request fails, even if another session has put that
  target on cooldown or an earlier target recovers. Switching loses the prompt cache and signed reasoning.
- **Moves on:** rate limit, overload and server errors, network and timeouts, auth, quota and plan limits, unreadable
  output, and 404 (the provider doesn't serve the model).
- **Disabled models are never used.** Every request and retry checks OpenCode's final model list, so disabling a model in
  config or disconnecting its provider takes effect at once, also for a session already using it. If the list can't be
  read, no target is used. With none left, the request fails with an error that names the alias. The alias itself stays
  in the picker.
- **Doesn't move on:** other invalid requests, content filter, unsupported operations. OpenCode handles context
  overflow and media limits before plugins see them.
- **Each target gets one immediate try per failure sequence.** After that, the ones that a retry can help (not a
  rejected login, say) are retried with OpenCode's backoff, whichever cooldown ends first. OpenCode allows ten retries, so
  this gives up after about 80 seconds, or later with a long retry-after. The error shown is the last target's. Cooldowns
  follow the provider's retry-after, up to 15 minutes.
- **A reply cut off midway** stays visible with an error, and the next target answers from the start. Tools that already
  ran are in its history and don't run again.
- **Limits:** the alias shows the smallest context, input and output limits, and only the input types, tools support
  and variants that every target has. The chosen variant is passed on by name, with the target's own settings for it.

## How `match` works

Two models match when their IDs are equal after removing provider decoration: anything up to the last `/`, dotted
prefixes (`us.anthropic.`), Bedrock's `-v1:0` and Vertex's `@default`. Case is ignored, and `.`, `_` and `-` are equal.
So `claude-opus-5-5`, `anthropic/claude-opus-5.5` and `us.anthropic.claude-opus-5-5` match. `-fast`, `-pro`, `:free` and
dates are kept, so those don't.

It can still be wrong:

- **Floating IDs.** `deepseek-v4.1-flash` or `*-latest` can be different versions at different providers. The plugin
  logs a warning when release dates are more than 45 days apart, but still uses them. Use `targets` or `providers`.
- **A provider can mislabel a model,** or serve it quantized or with other limits.
- **It misses unusual IDs,** such as `databricks-claude-opus-5-5`, a dated ID against an undated one, or a custom Azure
  deployment name. Use `targets` for those.

## Limitations

- **Your config's per-model settings, headers, variants, `modelID` and `package` don't reach targets.** OpenCode applies
  `providers.<id>.models.<model>` after plugins, so the copies miss them. `disabled`, `limit` and provider-level settings
  do work. List this plugin after other plugins that change models, for the same reason.
  - The final model list has these edits, but already merged with the provider's own settings and headers, which can
    include keys. Copying from it would freeze those into the target, and telling them apart again is guesswork.
  - The smallest fix is in OpenCode: let a plugin ask for its model transform to run after config, for example
    `ctx.model.transform(callback, { phase: "final" })`. The copy would then see the final, unmerged models.
- **System prompts and edit tools depend on words in the model ID,** such as "claude" or "gpt-". Target IDs contain the
  real ID, so they normally get the right ones. The alias name is in the ID too: don't put one family's name in an alias
  that also has targets from another. Kimi is matched by family, which hidden models don't expose, so Kimi models without
  "kimi" in their ID miss its prompt. Fixing this needs OpenCode to match on `modelID` and to find hidden models.
- `github-copilot/auto` can't be a target, because Copilot chooses its model itself.
- After a failed compaction, OpenCode retries without choosing a model again. All its retries hit the same target, for up
  to about 80 seconds, and then the compaction or the prompt that needed it fails. The next prompt uses another target.
  Titles and one-off generations use the session's target but never report failures here, so they don't move on either.
- A failed target is skipped by itself, not its whole provider.
- Cooldowns and session choices are in memory and reset when OpenCode restarts.
- A provider that lists a model several times, such as Bedrock's regions, gets one target for each, and so a larger
  share when balancing.

## Development

`npm install`, then `npm run check` and `npm test` (Node 24 or later). There is no build: OpenCode loads the TypeScript.

`OPENCODE_REPO=/path/to/patched/opencode npm run test:integration` runs the patched OpenCode from source (needs Bun and its
`bun install`) against fake providers for Anthropic messages, chat completions and OpenAI responses. It takes about two
minutes. Everything stays in a temporary folder, and on macOS a sandbox also blocks the network and your own OpenCode
data. Tests marked `todo` describe what needs a change in OpenCode.
