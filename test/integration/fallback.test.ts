import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { assistants, failOnce, history, type Name, names, ORDERS, refs, texts } from "./helpers.ts";
import type { Reply } from "./servers.ts";
import { setup } from "./setup.ts";

const FAILURES: Record<string, Reply | undefined> = {
  429: { status: 429 },
  401: { status: 401 },
  500: { status: 500 },
  404: { status: 404 },
  refused: undefined,
};
const REFUSALS: Record<string, [Reply, string]> = {
  400: [{ status: 400 }, "provider.invalid-request"],
  filter: [{ finish: "content-filter", text: "" }, "provider.content-filter"],
};
const byOrder = (names: string[]) =>
  names.flatMap((name) => ORDERS.map(([first]) => `${name}-${first}`));
const FAMILIES = [
  ...byOrder([...Object.keys(FAILURES), ...Object.keys(REFUSALS), "text", "tool", "round"]),
  "all429",
  "all500",
  "all401",
  "blipfirst",
  "blipmiddle",
  "wait",
];

describe("one conversation", { concurrency: false }, () => {
  let s: Awaited<ReturnType<typeof setup>>;
  before(async () => {
    const order = (family: string) => ORDERS.find(([first]) => family.endsWith(`-${first}`));
    s = await setup({
      families: FAMILIES,
      aliases: Object.fromEntries(
        FAMILIES.map((family) => [family, { targets: refs(family, order(family)) }]),
      ),
    });
  });
  afterEach(() => {
    const violations = s.violations();
    s.reset();
    assert.deepEqual(violations, []);
  });
  after(() => s?.stop());

  const retries = async (sessionID: string) =>
    (await s.opencode.observed()).filter(
      (entry) => entry.hook === "retry" && !entry.scope && entry.sessionID === sessionID,
    );

  for (const [name, failure] of Object.entries(FAILURES))
    for (const order of ORDERS)
      test(`1. ${name} moves on: ${order.join(" > ")}`, async () => {
        const [first, second, third] = order;
        const down = [s[first], s[second]];
        const ports = down.map((provider) => provider.port);
        for (const provider of down)
          if (failure) provider.respond = () => failure;
          else await provider.close();
        const family = `${name}-${first}`;
        const session = await s.opencode.session(`alias/${family}`);
        const started = Date.now();
        await session.prompt("hello there");
        const elapsed = Date.now() - started;
        if (!failure)
          for (const [index, provider] of down.entries()) await provider.listen(ports[index]);
        // The servers check the URL, key, headers and model ID of every request.
        assert.deepEqual(names(s.hits("hello there")), failure ? order : [third]);
        assert.deepEqual(
          (await retries(session.id)).map((entry) => entry.servedBy),
          [first, second],
        );
        const answers = await assistants(session);
        assert.deepEqual(answers.map(texts), ["ok"]);
        assert.equal(answers[0].model.id, `${family}@${refs(family, [third])}`);
        assert.ok(elapsed < 2000, `took ${elapsed} ms`);
      });

  for (const order of ORDERS)
    test(`2. stream cut in the text: ${order[0]} > ${order[1]}`, async () => {
      const [first, second] = order;
      s[first].respond = () => ({ text: "The first half", cut: true });
      const session = await s.opencode.session(`alias/text-${first}`);
      await session.prompt("tell me");
      const hits = s.hits("tell me");
      assert.deepEqual(names(hits), [first, second]);
      assert.ok(!history(hits[1]!).includes("The first half"), "the next target starts over");
      const [partial, answer, ...others] = await assistants(session);
      assert.equal(others.length, 0);
      assert.equal(texts(partial), "The first half", "the user still sees it");
      assert.equal(partial.error.type, "provider.transport");
      assert.equal(texts(answer), "ok");
    });

  for (const order of ORDERS)
    test(`2. stream cut after a tool call: ${order[0]} > ${order[1]}`, async () => {
      const [first, second] = order;
      const label = `cut-${first}`;
      const tool = { name: "tally", input: { label } };
      s[first].respond = () => ({ text: "Calling", reasoning: "thinking", tool, cut: true });
      s[second].respond = (hit) => (hit.raw.includes(`tally-result-${label}`) ? {} : { tool });
      const session = await s.opencode.session(`alias/tool-${first}`);
      await session.prompt(`please ${label}`);
      const hits = s.hits(`please ${label}`);
      // Chat completions only end a tool call with the reply, so a cut one never ran and the next target calls again.
      const ran = first !== "cha";
      assert.deepEqual(names(hits), ran ? [first, second] : [first, second, second]);
      assert.equal(history(hits[1]!).includes(`tally-result-${label}`), ran);
      const runs = (await s.opencode.observed()).filter((entry) => entry.tool === label);
      assert.equal(runs.length, 1, "the tool runs once");
      assert.equal(texts((await assistants(session)).at(-1)), "ok");
    });

  test("3. every target fails", { timeout: 200_000 }, async (t) => {
    for (const name of ["ant", "cha", "res"] as const)
      s[name].respond = (hit) => ({ status: Number(/all(\d+)/.exec(hit.raw)![1]) });
    await Promise.all(
      Object.entries({ all429: "rate-limit", all500: "internal", all401: "auth" }).map(
        async ([family, type]) => {
          const session = await s.opencode.session(`alias/${family}`);
          const started = Date.now();
          await session.prompt(`please ${family}`);
          const seconds = (Date.now() - started) / 1000;
          const hits = names(s.hits(`please ${family}`));
          t.diagnostic(`${family}: ${hits.join(" ")} in ${seconds.toFixed(1)} s`);
          // OpenCode allows ten retries, and none after an error that a retry can't fix.
          assert.equal(hits.length, family === "all401" ? 3 : 11);
          assert.deepEqual(hits.slice(0, 3), ["ant", "cha", "res"]);
          assert.ok(seconds < (family === "all401" ? 2 : 130), `took ${seconds} s`);
          const last = (await session.messages()).at(-1);
          assert.equal(last.outcome, "failed");
          assert.equal(last.error.type, `provider.${type}`);
          assert.match(last.error.message, /^(ant|cha|res) answered \d+$/);
        },
      ),
    );
  });

  for (const [family, blip, order] of [
    ["blipfirst", "ant", ["ant", "cha", "res", "ant"]],
    ["blipmiddle", "cha", ["ant", "cha", "res", "cha"]],
  ] as const)
    test(`3. a short failure recovers although the other targets can't: ${family}`, async () => {
      for (const name of ["ant", "cha", "res"] as const) s[name].respond = () => ({ status: 401 });
      failOnce(s[blip], family, { status: 500 });
      const session = await s.opencode.session(`alias/${family}`);
      await session.prompt(`please ${family}`);
      assert.deepEqual(names(s.hits(`please ${family}`)), order);
      assert.equal((await session.messages()).at(-1).outcome, "succeeded");
    });

  test("3. the last target's long retry-after doesn't hold up the others", async () => {
    failOnce(s.ant, "please wait", { status: 500 });
    s.cha.respond = () => ({ status: 401 });
    s.res.respond = () => ({ status: 429, headers: { "retry-after": "600" } });
    const session = await s.opencode.session("alias/wait");
    const started = Date.now();
    await session.prompt("please wait");
    assert.deepEqual(names(s.hits("please wait")), ["ant", "cha", "res", "ant"]);
    assert.ok(Date.now() - started < 15_000);
  });

  for (const [name, [reply, type]] of Object.entries(REFUSALS))
    for (const [first] of ORDERS)
      test(`4. ${name} stays: ${first}`, async () => {
        s[first].respond = () => reply;
        const session = await s.opencode.session(`alias/${name}-${first}`);
        await session.prompt("not allowed");
        assert.deepEqual(names(s.hits("not allowed")), [first]);
        assert.equal((await session.messages()).at(-1).error.type, type);
        s[first].respond = () => ({});
        await session.prompt("allowed");
        assert.deepEqual(
          names(s.hits("allowed")).slice(-1),
          [first],
          "the target isn't on cooldown",
        );
      });

  for (const order of ORDERS)
    test(`7. tools and reasoning across protocols: ${order.join(" > ")}, twice`, async () => {
      const session = await s.opencode.session(`alias/round-${order[0]}`);
      const turns = [...order, ...order];
      for (const [turn, serving] of turns.entries()) {
        for (const name of order as Name[])
          s[name].respond = (hit) => {
            if (name !== serving) return { status: 500 };
            const label = `turn${turn}`;
            return hit.raw.includes(`tally-result-${label}`)
              ? { text: `answer${turn}`, reasoning: `after${turn}` }
              : {
                  text: `call${turn}`,
                  reasoning: `before${turn}`,
                  tool: { name: "tally", input: { label } },
                };
          };
        await session.prompt(`question${turn}`);
        const last = s.hits(`question${turn}`).at(-1)!;
        assert.equal(last.provider, serving);
        for (let past = 0; past <= turn; past++)
          for (const word of [`question${past}`, `call${past}`, `tally-result-turn${past}`])
            assert.ok(history(last).includes(word), `turn ${turn} lacks ${word}`);
        // Its own signed reasoning from its first turn comes back. The servers check that no other one's does.
        if (turn >= order.length)
          assert.ok(
            [...history(last).matchAll(new RegExp(`native-${serving}-\\d+-`, "g"))].length >= 3,
            `turn ${turn} lacks ${serving}'s own reasoning`,
          );
      }
    });
});
