import assert from "node:assert/strict";
import { test } from "node:test";
import { history, names } from "./helpers.ts";
import type { Hit } from "./servers.ts";
import { setup, until } from "./setup.ts";

const COPILOT = "github-copilot/claude-opus-5.6";
const OPENAI = "openai/gpt-6.3-astra";

// OpenCode asks api.github.com about a Copilot login. Only macOS keeps the made-up key from getting there.
test(
  "OpenCode's own Copilot and OpenAI providers serve an alias, with their own hooks",
  { skip: process.platform !== "darwin" && "needs sandbox-exec" },
  async () => {
    const s = await setup({
      families: ["unused"],
      env: { COPILOT_GITHUB_TOKEN: "key-of-ant" },
      aliases: {
        unused: { match: "claude-unused-5.6" },
        copilot: { targets: [COPILOT, OPENAI] },
        openai: { targets: [OPENAI, COPILOT] },
      },
      config: ({ ant, res }) => ({
        providers: {
          "github-copilot": {
            settings: { baseURL: ant.baseURL },
            headers: { "x-tenant": ant.tenant },
          },
          openai: { settings: { baseURL: res.baseURL }, headers: { "x-tenant": res.tenant } },
        },
      }),
    });
    try {
      s.ant.catalogModel = "claude-opus-5.6";
      s.res.catalogModel = "gpt-6.3-astra";
      await s.opencode.api("POST", `/api/integration/openai/connect/key?${s.opencode.location}`, {
        key: s.res.key,
      });
      await until(async () => {
        const models = await s.opencode.models();
        return [COPILOT, OPENAI].every((model) => models.includes(model));
      });
      for (const [alias, first, second] of [
        ["copilot", s.ant, s.res],
        ["openai", s.res, s.ant],
      ] as const) {
        const answer = (hit: Hit) =>
          hit.raw.includes(`tally-result-${alias}`)
            ? { reasoning: "after" }
            : { reasoning: "before", tool: { name: "tally", input: { label: alias } } };
        first.respond = answer;
        second.respond = answer;
        const session = await s.opencode.session(`alias/${alias}`);
        await session.prompt(`${alias} one`);
        first.respond = () => ({ status: 429 });
        await session.prompt(`${alias} two`);
        const hits = s.hits(`${alias} one`);
        assert.deepEqual(names(hits), [first.id, first.id, first.id, second.id]);
        assert.ok(history(hits.at(-1)!).includes(`tally-result-${alias}`));
        for (const hit of hits) {
          // Copilot's hooks add these, and only to its own requests.
          assert.equal(
            hit.headers["x-interaction-type"],
            hit.provider === "ant" ? "conversation-agent" : undefined,
          );
          assert.equal(
            hit.headers["openai-intent"],
            hit.provider === "ant" ? "conversation-edits" : undefined,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.deepEqual(s.violations(), []);
    } finally {
      await s.stop();
    }
  },
);
