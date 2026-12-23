# OpenCode V2 plugin: model aliases (findings)

Date: 2026-12-22. OpenCode `v0.0.0-dev-1591`. Tested with `opencode ... --standalone` (private server, same config).

## Question
Can a V2 server plugin add / remove / update models of a provider at runtime, attach metadata, and can an alias model call the real model?

## Outcome

| Test | Result |
|---|---|
| Plain JS plugin in `.opencode/plugins/<name>/index.js` loads (no install needed) | Yes. A plain object `{ id, setup }` works, and so does `Plugin.define` from `@opencode/plugin`. |
| Add a model (`editor.models.set(pid, [...existing, extra])`) | Yes. Appears in `opencode models`. |
| Remove a model (`editor.models.remove`) | Yes |
| Update a model (`editor.models.update`, `ctx.model.transform` `editor.update`) | Yes (`family` change visible in the list) |
| Change inputs + `ctx.provider.reload()` | Yes. Add/remove is re-evaluated on each reload. |
| `experimental` metadata inside transforms (`editor.get`) | Survives and updates across reloads |
| `experimental` via `ctx.model.list()` | **Stripped to `{}`** (schema-encoded output). Keep alias metadata in a plugin-local `Map`. |
| Alias `id` differs from `modelID` | Yes. Upstream request carries `modelID`. |
| Request for `fake/my-alias` sends real model upstream | **Yes**: server received `"model":"real-model"` (chat and title requests) |

### Gotchas
- `ctx.model.list()` returns `{ location, data }`, not an array. Use `.data`. (Docs show it as an array.)
- `Model.Info` has no metadata field. `experimental` is typed and its unknown keys are dropped on API output.
- A model alias = `{ ...source, id: alias, name: alias }`. `modelID` stays the source's.
- Not yet verified: alias shown in the TUI model picker.

## Test 1: add / remove / update / metadata (project plugin, github-copilot provider)

File: `.opencode/plugins/alias-test/index.js`. Writes `result.log`. Run: `opencode models --standalone`.

```js
import { appendFileSync, writeFileSync } from "node:fs"
const LOG = "/private/var/folders/kr/wnj44z4912n4dxqr6s7mcb7h0000gn/T/opencode/alias-test/result.log"
const log = (k, v) => appendFileSync(LOG, k + ": " + JSON.stringify(v) + "\n")
const PID = "github-copilot"
const SRC = "claude-sonnet-5.5"
const VICTIM = "claude-haiku-4.5"
const state = { addAlias: true, removeVictim: true, tag: "v1" }

export default {
  id: "alias-test",
  async setup(ctx) {
    writeFileSync(LOG, "")
    await ctx.provider.transform((editor) => {
      const rec = editor.get(PID)
      if (!rec) { log("provider-missing", editor.list().map(r => r.provider.id)); return }
      const src = rec.models.get(SRC)
      if (!src) { log("src-missing", [...rec.models.keys()].slice(0, 5)); return }
      if (state.addAlias) {
        editor.models.set(PID, [...rec.models.values(), {
          ...src, id: "my-alias", name: "My Alias",
          experimental: { aliasOf: PID + "/" + SRC, tag: state.tag },
        }])
      }
      if (state.removeVictim) editor.models.remove(PID, VICTIM)
      editor.models.update(PID, SRC, (m) => { m.experimental = { ...m.experimental, touched: state.tag } })
    })
    await ctx.model.transform((editor) => {
      const a = editor.get(PID, "my-alias"), x = editor.get(PID, SRC)
      log("model-editor-view", { alias: a?.experimental, src: x?.experimental, family: a?.family })
      if (a) editor.update(PID, "my-alias", (m) => { m.experimental = { viaModelTransform: true }; m.family = "alias-family" })
    })
    const dump = async (label) => {
      const raw = await ctx.model.list(); if (!Array.isArray(raw)) log("list-shape", Object.keys(raw)); const all = Array.isArray(raw) ? raw : (raw.items ?? raw.models ?? raw.data ?? Object.values(raw))
      const pick = (id) => all.find(m => m.providerID === PID && m.id === id)
      const a = pick("my-alias"), s = pick(SRC)
      log(label, {
        aliasPresent: !!a, aliasName: a?.name, aliasId: a?.id, aliasModelID: a?.modelID,
        aliasExperimental: a?.experimental, aliasFamily: a?.family, aliasKeys: a && Object.keys(a), srcExperimental: s?.experimental,
        victimPresent: !!pick(VICTIM), srcName: s?.name,
      })
    }
    await dump("after-setup")
    state.addAlias = false; state.removeVictim = false; state.tag = "v2"
    await ctx.provider.reload()
    await dump("after-reload-remove-alias-restore-victim")
    state.addAlias = true; state.tag = "v3"
    await ctx.provider.reload()
    await dump("after-reload-readd-alias")
  },
}
```

## Test 2: does the alias send the real model upstream?

Fake OpenAI-compatible server (`node server.mjs`, logs bodies to `requests.log`):

```js
import http from "node:http"
import { appendFileSync } from "node:fs"
http.createServer((req, res) => {
  let b = ""; req.on("data", c => b += c); req.on("end", () => {
    appendFileSync("/private/var/folders/kr/wnj44z4912n4dxqr6s7mcb7h0000gn/T/opencode/alias-test2/requests.log", req.url + " " + b.slice(0, 3000) + "\n")
    let m = {}; try { m = JSON.parse(b) } catch {}
    const ch = (d) => "data: " + JSON.stringify(d) + "\n\n"
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(ch({ id: "c1", object: "chat.completion.chunk", model: m.model, choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }] })
      + ch({ id: "c1", object: "chat.completion.chunk", model: m.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      + "data: [DONE]\n\n")
  })
}).listen(48123, "127.0.0.1")
```

File: `.opencode/plugins/p/index.js`. Run: `opencode run --standalone -m fake/my-alias 'ping'`, then check `requests.log` for `"model":"real-model"`.

```js
import { Model, Plugin, Provider } from "@opencode/plugin"
export default Plugin.define({
  id: "alias-wire-test",
  async setup(ctx) {
    const pid = Provider.ID.make("fake")
    const real = { ...Model.Info.default(pid, Model.ID.make("real-model")), name: "Real" }
    const alias = { ...real, id: Model.ID.make("my-alias"), name: "Alias" }
    await ctx.provider.transform((editor) => {
      editor.add({ info: { ...Provider.Info.empty(pid), name: "Fake", activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "http://127.0.0.1:48123/v1" } }, models: [real, alias] })
    })
  },
})
```

## Test 3: a dedicated `alias` provider that routes to a real provider (no translation layer)

Source read: a shallow clone of the opencode repo (`packages/core/src/model-resolver.ts`, `provider.ts`, `plugin/provider/litellm.ts`).

### How a request is resolved (from the code)
- The resolver looks the model up by `(providerID, id)`, then builds the call from that `Model.Info`: `package`, `modelID`, `settings`, `headers`, `body`. Settings are the provider's `settings` overlaid with the model's `settings`.
- The credential comes from the **provider**, not the model: `integrations.connection.active(provider.integrationID ?? providerID)`.
- Provider availability uses the same key: a provider with `integrationID: X` is available when integration X has a connection, with no extra activation needed.
- `canonical` on the provider or model makes OpenCode treat it as that provider for provider-specific behaviour such as settings and gzip.

So an alias provider needs no new package or protocol code. Copy the target provider's `Provider.Info` and target model, and change only `id`, `name`, `integrationID` and `canonical`. The target's package, `modelID`, headers, credentials and OAuth all carry over.

### Outcome
| Check | Result |
|---|---|
| Provider `alias` registered from a plugin, listed in `ctx.provider.list()` | Yes |
| Models `alias/fast`, `alias/smart` appear in `opencode models` | Yes |
| Alias model keeps target `package` (`@opencode/ai/providers/anthropic`) and real `modelID` | Yes |
| `opencode run -m alias/fast 'Reply with exactly: pong'` using the user's existing github-copilot login | **Yes**, replied `pong`, no auth error, no extra credentials |

### Limits found
- **One `integrationID` per provider.** An alias provider can only authenticate against one real integration. Aliases that target different providers (copilot + openai) need one alias provider per target, e.g. `alias-github-copilot` and `alias-openai`, or a custom `package` that dispatches itself.
- **Static routing.** This is a rename or redirect that is resolved when the provider is built. Fallback, load balancing and per-request routing are not possible this way.
- The alias provider is a copy of the target provider's info at transform time, so it follows the target if `reload()` is called when the target changes.
- Not checked: the TUI model picker, multi-target grouping, other providers such as OpenAI (OAuth) or Anthropic API key, variants, and `@opencode/ai` custom/npm `package` loading (`Provider.loadPackage(specifier, npm)`) as a way to write a real router.
- Gateway plugins in core (`litellm`, `portkey`, `kong`, `bifrost` in `plugin/provider/`) proxy to an external gateway and add discovery and sign-in. They are not an in-process alias mechanism.

File: `.opencode/plugins/alias/index.js`. Run: `opencode run --standalone -m alias/fast '...'`.

```js
import { appendFileSync, writeFileSync } from "node:fs"
import { Plugin, Provider } from "@opencode/plugin"
const LOG = "/private/var/folders/kr/wnj44z4912n4dxqr6s7mcb7h0000gn/T/opencode/alias-test3/result.log"
const log = (k, v) => appendFileSync(LOG, k + ": " + JSON.stringify(v) + "\n")

// Hard-coded for the test. Would come from ctx.options.aliases.
const ALIASES = { fast: "github-copilot/claude-haiku-4.5", smart: "github-copilot/claude-sonnet-5.5" }
const ALIAS_PROVIDER = "alias"

export default Plugin.define({
  id: "alias-provider",
  async setup(ctx) {
    writeFileSync(LOG, "")
    await ctx.provider.transform((editor) => {
      const out = {}
      for (const [alias, target] of Object.entries(ALIASES)) {
        const [pid, ...rest] = target.split("/")
        const rec = editor.get(pid)
        const model = rec?.models.get(rest.join("/"))
        if (!rec || !model) { log("target-missing", target); continue }
        const g = (out[pid] ??= { rec, models: [] })
        g.models.push({ ...structuredClone(model), providerID: ALIAS_PROVIDER, id: alias, name: alias })
      }
      // one alias provider per target integration. Test uses a single target provider.
      const [pid, g] = Object.entries(out)[0] ?? []
      if (!g) return
      editor.add({
        info: {
          ...structuredClone(g.rec.provider),
          id: ALIAS_PROVIDER,
          name: "Alias",
          integrationID: g.rec.provider.integrationID ?? pid,
          canonical: g.rec.provider.canonical ?? pid,
        },
        models: g.models,
      })
    })
    const raw = await ctx.provider.list()
    log("providers", (raw.data ?? raw).map((p) => p.id))
    const ms = await ctx.model.list()
    log("alias-models", (ms.data ?? ms).filter((m) => m.providerID === ALIAS_PROVIDER).map((m) => ({ id: m.id, modelID: m.modelID, pkg: m.package, canonical: m.canonical })))
  },
})
```

## Round 2: one alias provider over many real providers, with fallback and load balancing

Test 3 only renamed a single provider, so it can't do this. Findings from the code (clone at `/private/var/folders/kr/wnj44z4912n4dxqr6s7mcb7h0000gn/T/opencode/src/opencode`) and from two research agents. Items marked (run) were run against the installed app with `--standalone`.

### What a model is at runtime
- A `LanguageModel` is plain data (`api`, `options`, ...). A provider package is any module exporting `model(modelID, settings) => LanguageModel`. `Model.Info.package` may be a `file://` URL (`Provider.loadPackage`, no install).
- `Api.make({ name, kind: "language", stream })` makes a model whose `stream(request, ctx)` is user code. It can call another model's stream, which is the hook for failover and balancing.
- No retry-to-another-model exists in core. `model-retry.ts` retries the same model with backoff. The `retry` session hook can only change `{retry, delay}`.

### Route A: custom router package (run, mechanics only)
Dir: `/private/var/folders/kr/wnj44z4912n4dxqr6s7mcb7h0000gn/T/opencode/router-y1/` (`router.mjs`, `ai-bundle.mjs`, `build.mjs`, plugin `.opencode/plugins/alias/index.js`).
- Ordered fallback (run): targets [always-500, good] answered from the good one. Each failing target was tried before the next.
- Round-robin (run): successive LLM calls went to different targets (module-level counter).
- All targets failing (run): ends with a clear `server_error`.
- Usage tokens and `finish` reach the session correctly (run).
- Constraint 1: a `file://` module **cannot import `@opencode/ai`**. The binary only exposes `effect` and `@opencode/plugin` to plugin code. The workaround was to bundle a private copy of `packages/ai` (about 590 KB) into the router with `Bun.build`, keeping `effect` external. This can drift from the host version.
- Constraint 2: the model built by the bundle's `Provider.make(...).model()` carries the bundle's private symbol, so the host rejects it. Return `{ ...built, api }` with the raw `Api.make` record.
- Constraint 3: a failure after the first streamed event cannot be retried without duplicating output. Failover only works before the first event.
- Constraint 4: plugin-supplied settings must be JSON (no `undefined` values).
- Not tested: real providers, tool calls, 429 classification.

### Credentials and fidelity for real providers (read; shape checked by run)
- `ctx.integration.connection.active(id)` returns a handle. `.resolve(conn)` returns the credential and refreshes OAuth itself (`integration.ts` ~830), so resolve per request and don't cache the value. It is available to Promise plugins.
- User logins found: github-copilot, openai (ChatGPT OAuth), opencode (zen), all `oauth`; openrouter is `key`; anthropic is not logged in.
- A router that calls a target's `stream` directly **skips every provider hook** keyed by that provider (`model.request`, `http.request`). It would have to rebuild them: Copilot interaction headers, token rewrite and `apiEndpoint`; ChatGPT account id, session headers, zstd and base URL; zen headers; OpenRouter attribution headers.

| Target | Router (route A) |
|---|---|
| API key providers (openrouter, openai key, anthropic key) | easy |
| opencode zen | medium |
| ChatGPT OAuth | hard |
| github-copilot | hardest (per-request header rewrite, auto routing) |

### Route B: stay in the normal pipeline (read, not run)
- Session hook `experimental.model.resolve` can swap the model per request, so it can pick a target (round-robin, or advance after failure). Hooks and credentials stay the real provider's, so there is full fidelity.
- But `session/runner/model.ts` ~134-145 only allows a swap **within the same providerID**. Other providers return `ModelUnavailableError`.
- Combined with the `retry` hook (it can flag the failed target, and the next attempt re-runs `resolve`), a cross-provider router would be simple and fully faithful.
- Candidate core change (a feature request or local patch): relax the same-provider guard so `resolver.resolve(model)` runs for any provider.
- Same-provider only today: an alias provider can hold hidden models per target of one provider and rotate with `resolve` + `retry`.
- The `http.request` hook can short-circuit with `evt.response`, so it can fail over only between targets with the **same wire protocol**.

### Verdict
- Fallback and load balancing across providers **cannot be done cleanly with plugins alone today**. Pick one trade-off:
  1. Route A. Works now, but needs a bundled copy of `@opencode/ai` and credential and header rebuilding per provider, which is fine for API-key targets and fragile for OAuth ones.
  2. Route B plus a small core patch (allow cross-provider in `experimental.model.resolve`). The cleanest and most faithful, but it needs a core change.
- Suggested next step: build a dev binary with the one-line patch and verify route B end to end (alias provider, plugin `resolve` + `retry` hooks, real Copilot and OpenAI targets).
