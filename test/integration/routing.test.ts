import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { assistants, failOnce, history, type Name, names, refs, sleep, texts } from "./helpers.ts";
import { setup, spell, until } from "./setup.ts";

const NAMES: Name[] = ["ant", "cha", "res"];
const SUMMARY = [
  "Objective",
  "Requirements",
  "Decisions",
  "Work State",
  "Next Move",
  "Relevant Files",
  "Important Context",
]
  .map((heading) => `## ${heading}\n- something`)
  .join("\n\n");
const CORE = "OpenCode retries this without choosing a model again";

describe("sessions and models", { concurrency: false }, () => {
  let s: Awaited<ReturnType<typeof setup>>;
  const fallbacks = [
    "wait",
    "title",
    "compact",
    "auto",
    "sub",
    "variant",
    "off",
    "midway",
    "leave",
    "pair",
    "generate",
    "config",
  ];
  before(async () => {
    s = await setup({
      families: [...fallbacks, "spread", "opus"],
      cooldown: 6,
      aliases: {
        ...Object.fromEntries(fallbacks.map((family) => [family, { targets: refs(family) }])),
        spread: { match: "claude-spread-5.6", strategy: "balance" },
        opus: { match: "claude-opus-5.6" },
      },
    });
  });
  afterEach(() => {
    const violations = s.violations();
    s.reset();
    assert.deepEqual(violations, []);
  });
  after(() => s?.stop());

  test("5. balance: spread, sticky, and moving only on failure", async (t) => {
    const start = async (count: number, prefix: string) => {
      const sessions = await Promise.all(
        Array.from({ length: count }, async (_, index) => ({
          name: `${prefix}-${index}.`,
          session: await s.opencode.session("alias/spread"),
        })),
      );
      await Promise.all(sessions.map(({ name, session }) => session.prompt(`${name} 1`)));
      return sessions;
    };
    const sessions = await start(24, "early");
    const chosen = sessions.map(({ name }) => names(s.hits(name))[0]!);
    const count = (list: string[]) =>
      NAMES.map((name) => list.filter((other) => other === name).length);
    t.diagnostic(`24 sessions: ${count(chosen)}`);
    assert.ok(count(chosen).every((sessions) => sessions > 0));

    const victim = chosen.indexOf("ant");
    failOnce(s.ant, sessions[victim]!.name, { status: 500 });
    const before = Date.now();
    await Promise.all(sessions.map(({ name, session }) => session.prompt(`${name} 2`)));
    const failed = Date.now();
    const during = await start(12, "during");
    assert.ok(Date.now() - before < 6000, "the cooldown still runs");
    assert.deepEqual(
      count(during.flatMap(({ name }) => names(s.hits(name))))[0],
      0,
      "new sessions avoid it",
    );
    await Promise.all(sessions.map(({ name, session }) => session.prompt(`${name} 3`)));
    for (const [index, { name }] of sessions.entries()) {
      const used = names(s.hits(name));
      if (index !== victim) assert.deepEqual(used, Array(3).fill(chosen[index]));
      else {
        assert.equal(used.length, 4);
        assert.deepEqual(used.slice(0, 2), ["ant", "ant"]);
        assert.notEqual(used[2], "ant");
        assert.equal(used[3], used[2], "it doesn't go back");
      }
    }
    await sleep(6000 - (Date.now() - failed) + 100);
    const later = await start(24, "later");
    assert.ok(
      count(later.flatMap(({ name }) => names(s.hits(name))))[0]! > 0,
      "used again afterwards",
    );
  });

  test("5. a retry-after longer than the cooldown is honoured", async () => {
    failOnce(s.ant, "slow down", { status: 429, headers: { "retry-after": "10" } });
    const first = async (text: string) => {
      const session = await s.opencode.session("alias/wait");
      await session.prompt(text);
      return names(s.hits(text));
    };
    const started = Date.now();
    assert.deepEqual(await first("slow down"), ["ant", "cha"]);
    await sleep(7500 - (Date.now() - started));
    assert.deepEqual(await first("after seven"), ["cha"]);
    await sleep(10_500 - (Date.now() - started));
    assert.deepEqual(await first("after ten"), ["ant"]);
  });

  test("6. match: spellings, versions, and providers coming and going", async () => {
    const session = await s.opencode.session("alias/opus");
    let turn = 0;
    const ask = async () => {
      const text = `opus question ${++turn}.`;
      await session.prompt(text);
      return s.hits(text).map((hit) => `${hit.provider} ${hit.body.model}`);
    };
    const wire = (name: Name) => `${name} ${name}-wire-${spell[name]!("opus")}`;
    assert.deepEqual(await ask(), [wire("ant")]);

    // Signing out.
    const credential = (
      await s.opencode.api("GET", `/api/credential?${s.opencode.location}`)
    ).data.find((credential: any) => credential.integrationID === "ant");
    await s.opencode.api("DELETE", `/api/credential/${credential.id}`);
    await until(async () => !(await s.opencode.models()).some((id) => id.startsWith("ant/")));
    assert.deepEqual(await ask(), [wire("cha")]);

    // Signing in again doesn't move the session, but a new one gets it.
    await s.opencode.api("POST", `/api/integration/ant/connect/key?${s.opencode.location}`, {
      key: s.ant.key,
    });
    await until(async () => (await s.opencode.models()).some((id) => id.startsWith("ant/")));
    assert.deepEqual(await ask(), [wire("cha")]);
    const other = await s.opencode.session("alias/opus");
    await other.prompt("another opus session");
    assert.deepEqual(names(s.hits("another opus session")), ["ant"]);

    // Denied by policy, and allowed again.
    const deny = (...names: Name[]) => ({
      policies: names.map((resource) => ({ action: "provider.use", resource, effect: "deny" })),
    });
    await s.opencode.setConfig(s.config(deny("cha", "ant")));
    await until(async () => !(await s.opencode.models()).some((id) => /^(cha|ant)\//.test(id)));
    assert.deepEqual(await ask(), [wire("res")]);
    for (const provider of [s.ant, s.cha, s.res]) provider.respond = () => ({ status: 401 });
    assert.deepEqual(await ask(), [wire("res")], "no other version steps in");
    await s.opencode.setConfig(s.config(deny(...NAMES)));
    await until(async () => !(await s.opencode.models()).includes("alias/opus"));
    assert.deepEqual(await ask(), []);
    assert.equal((await session.messages()).at(-1).error.message, "Model unavailable: alias/opus");
    for (const provider of [s.ant, s.cha, s.res]) provider.respond = () => ({});
    await s.opencode.setConfig(s.config());
    await until(
      async () =>
        (await s.opencode.models()).filter((id) => id.includes("claude-opus-5")).length === 6,
    );
    assert.equal((await ask()).length, 1);
  });

  test("8. title: made by the session's target", async () => {
    s.ant.respond = () => ({ status: 401 });
    s.cha.respond = (hit) => (hit.kind === "title" ? { text: "A good title" } : {});
    const session = await s.opencode.session("alias/title", { title: undefined });
    const title = async () => (await s.opencode.api("GET", session.path)).data.title;
    await session.prompt("name this");
    await until(() => s.hits("name this").some((hit) => hit.kind === "title"));
    await sleep(500);
    assert.deepEqual(names(s.hits("name this").filter((hit) => hit.kind === "chat")), [
      "ant",
      "cha",
    ]);
    // The title starts next to the first request, so it can fail with it. The next prompt tries again.
    if ((await title()) !== "A good title") await session.prompt("name this again");
    await until(async () => (await title()) === "A good title");
  });

  test("8. compaction: served by the session's target, and usable by the next one", async () => {
    const session = await s.opencode.session("alias/compact");
    await session.prompt("remember one");
    await session.prompt("remember two");
    s.ant.respond = (hit) => (hit.kind === "compaction" ? { text: SUMMARY } : { status: 500 });
    await s.opencode.api("POST", `${session.path}/compact`, {});
    await session.wait();
    const compaction = (await session.messages()).find((message) => message.type === "compaction");
    assert.equal(compaction.status, "completed");
    await session.prompt("go on");
    const hits = s.hits("go on");
    assert.deepEqual(names(hits), ["ant", "cha"]);
    assert.ok(history(hits[1]!).includes("## Next Move"));
  });

  /** Fills the context, so that the next prompt has to compact first, and breaks the target that would do it. */
  const full = async () => {
    const session = await s.opencode.session("alias/auto");
    s.ant.respond = () => ({ inputTokens: 199_000 });
    await session.prompt("fill it");
    s.ant.respond = () => ({ status: 401 });
    for (const provider of [s.cha, s.res])
      provider.respond = (hit) => (hit.kind === "compaction" ? { text: SUMMARY } : {});
    await session.prompt("now full");
    return session;
  };

  test("8. compaction: after a failing target, the next prompt moves on", async () => {
    const session = await full();
    assert.equal((await session.messages()).at(-1).error?.type, "provider.auth");
    await session.prompt("once more");
    assert.equal((await session.messages()).at(-1).outcome, "succeeded");
    assert.deepEqual([...new Set(names(s.hits("once more")))], ["cha"]);
  });

  test("8. compaction: a failing target is replaced at once", { todo: CORE }, async () => {
    await sleep(6100);
    const session = await full();
    assert.equal((await session.messages()).at(-1).outcome, "succeeded");
  });

  test("8. one-off generation: a failing target is replaced", { todo: CORE }, async () => {
    s.ant.respond = () => ({ status: 401 });
    const session = await s.opencode.session("alias/generate");
    const { data } = await s.opencode.api("POST", `${session.path}/generate`, {
      prompt: "just once",
    });
    assert.equal(data.text, "ok");
  });

  test(
    "a model's own settings in config reach the target",
    { todo: "OpenCode applies them after plugins" },
    async () => {
      const [ant] = refs("config") as [string];
      const [provider, id] = ant.split("/") as [string, string];
      const modelID = "ant-wire-from-config";
      await s.opencode.setConfig(
        s.config({ providers: { [provider]: { models: { [id]: { modelID } } } } }),
      );
      const direct = await s.opencode.session(ant);
      await until(async () => {
        await direct.prompt("direct");
        return s.hits("direct").at(-1)!.body.model === modelID;
      });
      const session = await s.opencode.session("alias/config");
      await session.prompt("through the alias");
      await s.opencode.setConfig(s.config());
      assert.equal(s.hits("through the alias")[0]!.body.model, modelID);
    },
  );

  test("8. subagents use the alias and choose for themselves", async () => {
    s.ant.respond = (hit) => {
      if (!hit.raw.includes("parent question")) return { status: 500 };
      if (hit.raw.includes("tool_result")) return {};
      return {
        tool: {
          name: "subagent",
          input: { agent: "general", description: "child", prompt: "child question" },
        },
      };
    };
    s.cha.respond = () => ({ text: "child answer" });
    const session = await s.opencode.session("alias/sub");
    await session.prompt("parent question");
    await until(() => s.hits("child answer").length > 0);
    await session.wait();
    assert.deepEqual(
      names(s.hits("child question").filter((hit) => !hit.raw.includes("parent question"))),
      ["ant", "cha"],
    );
    const parent = s.hits("parent question");
    assert.ok(history(parent.at(-1)!).includes("child answer"));
    assert.deepEqual(
      [...new Set(names(parent))],
      ["ant"],
      "the child's failure doesn't move the parent",
    );
  });

  test("9. variants: each target gets its own settings", async () => {
    const effort = { ant: 4000, cha: "high", res: "high" };
    s.ant.respond = () => ({ status: 500 });
    s.cha.respond = () => ({ status: 500 });
    const session = await s.opencode.session("alias/variant#high");
    await session.prompt("think hard");
    const hits = s.hits("think hard");
    assert.deepEqual(names(hits), NAMES);
    for (const hit of hits)
      assert.equal(hit.body[`${hit.provider}-effort`], effort[hit.provider as Name]);
    const plain = await s.opencode.session("alias/variant");
    await plain.prompt("think normally");
    assert.ok(s.hits("think normally").every((hit) => !("res-effort" in hit.body)));
  });

  const disable = (...off: string[]) => ({
    providers: Object.fromEntries(
      off.map((ref) => {
        const [provider, ...id] = ref.split("/");
        return [provider, { models: { [id.join("/")]: { disabled: true } } }];
      }),
    ),
  });

  test("11. disabled models get no request, also when disabled in use", async () => {
    const [ant, cha, res] = refs("off") as [string, string, string];
    const session = await s.opencode.session("alias/off");
    await session.prompt("before");
    assert.deepEqual(names(s.hits("before")), ["ant"]);
    await s.opencode.setConfig(s.config(disable(ant)));
    await until(async () => !(await s.opencode.models()).includes(ant));
    await session.prompt("one is off");
    assert.deepEqual(names(s.hits("one is off")), ["cha"]);
    s.cha.respond = () => ({ status: 500 });
    s.res.respond = () => ({ status: 401 });
    await s.opencode.setConfig(s.config(disable(ant, cha)));
    await until(async () => !(await s.opencode.models()).includes(cha));
    await session.prompt("two are off");
    assert.deepEqual(names(s.hits("two are off")), ["res"]);
    await s.opencode.setConfig(s.config(disable(ant, cha, res)));
    await until(async () => !(await s.opencode.models()).includes(res));
    await session.prompt("all are off");
    assert.deepEqual(names(s.hits("all are off")), []);
    assert.match(
      JSON.stringify((await session.messages()).at(-1)),
      /alias\/off has no usable target/,
    );
    await s.opencode.setConfig(s.config());
    await until(async () => (await s.opencode.models()).includes(ant));
  });

  test("11. a model disabled while another one is failing is skipped", async () => {
    const cha = refs("midway")[1]!;
    s.ant.respond = () => {
      void s.opencode.setConfig(s.config(disable(cha)));
      return { status: 500, delayMs: 3000 };
    };
    const session = await s.opencode.session("alias/midway");
    await session.prompt("midway through");
    assert.ok(!(await s.opencode.models()).includes(cha));
    assert.deepEqual(names(s.hits("midway through")), ["ant", "res"]);
    await s.opencode.setConfig(s.config());
    await until(async () => (await s.opencode.models()).includes(cha));
  });

  test("12. concurrent sessions keep their own target, history and failures", async () => {
    const [a, b] = await Promise.all([
      s.opencode.session("alias/pair"),
      s.opencode.session("alias/pair"),
    ]);
    s.ant.respond = (hit) => {
      if (hit.raw.includes("alpha 2")) return { status: 500, delayMs: 50 };
      return { delayMs: 100, reasoning: "hm" };
    };
    for (const turn of [1, 2, 3])
      await Promise.all([a.prompt(`alpha ${turn}`), b.prompt(`beta ${turn}`)]);
    assert.deepEqual(names(s.hits("alpha")), ["ant", "ant", "cha", "cha"]);
    assert.deepEqual(names(s.hits("beta")), ["ant", "ant", "ant"]);
    for (const hit of s.hits("alpha")) assert.ok(!hit.raw.includes("beta"));
    for (const session of [a, b])
      assert.deepEqual((await assistants(session)).map(texts), ["ok", "ok", "ok"]);
  });

  test("10. hooks follow the serving provider", async () => {
    const seen = (await s.opencode.observed()).filter(
      (entry) => entry.hook && entry.providerID === "alias",
    );
    for (const entry of seen) {
      assert.ok(entry.model.includes(`@${entry.servedBy}/`), JSON.stringify(entry));
      assert.ok([undefined, entry.servedBy].includes(entry.scope), JSON.stringify(entry));
    }
    for (const hook of [
      "context",
      "title",
      "compaction",
      "model.request",
      "http.request",
      "http.response",
      "retry",
    ]) {
      const count = (scoped: boolean) =>
        seen.filter((entry) => entry.hook === hook && (entry.scope !== undefined) === scoped)
          .length;
      assert.ok(count(true) > 0, `${hook} never ran`);
      assert.equal(count(true), count(false), hook);
    }
  });
});
