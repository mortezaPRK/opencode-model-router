import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldSwitch } from "../src/errors.ts";
import { findTargets, mayMixVersions, modelKey, refOf } from "../src/match.ts";
import { aliasFields, targetFields, targetID } from "../src/models.ts";
import { parseOptions } from "../src/options.ts";
import { createRouter, type Route } from "../src/router.ts";

const DAY = 24 * 60 * 60 * 1000;
const candidate = (ref: string, extra: object = {}) => {
  const [providerID, ...id] = ref.split("/");
  return {
    providerID: providerID!,
    id: id.join("/"),
    enabled: true,
    time: { released: 1000 * DAY },
    ...extra,
  };
};

test("options: both kinds of alias and defaults", () => {
  const options = parseOptions({
    models: {
      smart: { targets: ["a/x", "b/vendor/y"], strategy: "balance", name: "Smart" },
      opus: { match: "claude-opus-5.6", providers: ["b", "a"] },
    },
  });
  assert.equal(options.cooldownMs, 60_000);
  assert.deepEqual(options.aliases.get("smart"), {
    name: "Smart",
    strategy: "balance",
    source: { type: "targets", refs: ["a/x", "b/vendor/y"] },
  });
  assert.deepEqual(options.aliases.get("opus"), {
    name: "opus",
    strategy: "fallback",
    source: { type: "match", ids: ["claude-opus-5.6"], providers: ["b", "a"] },
  });
  assert.equal(parseOptions(undefined).aliases.size, 0);
});

test("options: mistakes are named", () => {
  const bad = (alias: unknown) => () => parseOptions({ models: { a: alias } });
  assert.throws(bad({}), /either "targets" or "match"/);
  assert.throws(bad({ targets: ["a/b"], match: "b" }), /either/);
  assert.throws(bad({ targets: ["b"] }), /provider\/model/);
  assert.throws(bad({ targets: ["a/b#high"] }), /provider\/model/);
  assert.throws(bad({ targets: ["a/b", "github-copilot/auto"] }), /auto can't be a target/);
  assert.throws(bad({ match: "auto" }), /"auto" can't be matched/);
  assert.throws(bad({ targets: [] }), /non-empty/);
  assert.throws(bad({ targets: ["a/b"], providers: ["a"] }), /only applies/);
  assert.throws(bad({ match: "b", strategy: "random" }), /strategy/);
  assert.throws(bad({ match: "b", stratgy: "balance" }), /unknown option "stratgy"/);
  assert.throws(() => parseOptions({ cooldown: -1 }), /cooldown/);
  assert.throws(() => parseOptions({ models: { "a/b": { match: "x" } } }), /may only contain/);
});

test("match: provider decoration is ignored", () => {
  for (const id of [
    "claude-opus-5.5",
    "claude-opus-5-5",
    "anthropic/claude-opus-5.5",
    "auto/anthropic/claude-opus-5.5",
    "us.anthropic.claude-opus-5-5",
    "claude-opus-5-5@default",
  ])
    assert.equal(modelKey(id), "claude-opus-5-5", id);
  assert.equal(modelKey("anthropic.claude-sonnet-4-5-20250929-v1:0"), "claude-sonnet-4-5-20250929");
});

test("match: different versions and tiers stay apart", () => {
  const ids = [
    "gpt-6",
    "gpt-6.1",
    "gpt-6.1-sol",
    "gpt-6.1-sol-fast",
    "gpt-6.1-sol-pro",
    "gpt-6.1-sol:free",
    "gpt-6.1-sol-2026-09-29",
  ];
  assert.equal(new Set(ids.map(modelKey)).size, ids.length);
});

test("match: finds enabled chat models by ID, in provider order", () => {
  const models = [
    candidate("copilot/claude-opus-5.6"),
    candidate("copilot/claude-opus-5.5"),
    candidate("openrouter/anthropic/claude-opus-5.6"),
    candidate("openai/gpt-fast", { modelID: "claude-opus-5.6" }),
    candidate("off/claude-opus-5.6", { enabled: false }),
    candidate("image/claude-opus-5.6", { type: "image" }),
  ];
  const find = (source: Parameters<typeof findTargets>[0]) =>
    findTargets(source, models).map(refOf);
  assert.deepEqual(find({ type: "match", ids: ["claude-opus-5.6"] }), [
    "copilot/claude-opus-5.6",
    "openrouter/anthropic/claude-opus-5.6",
  ]);
  assert.deepEqual(
    find({ type: "match", ids: ["claude-opus-5-6"], providers: ["openrouter", "copilot"] }),
    ["openrouter/anthropic/claude-opus-5.6", "copilot/claude-opus-5.6"],
  );
  assert.deepEqual(
    find({ type: "match", ids: ["claude-opus-5.6", "claude-opus-5.5"], providers: ["copilot"] }),
    ["copilot/claude-opus-5.6", "copilot/claude-opus-5.5"],
  );
  assert.deepEqual(find({ type: "targets", refs: ["missing/x", "copilot/claude-opus-5.5"] }), [
    "copilot/claude-opus-5.5",
  ]);
});

test("match: far apart release dates under one ID are suspicious", () => {
  const at = (ref: string, days: number) => candidate(ref, { time: { released: days * DAY } });
  assert.equal(mayMixVersions([at("a/deepseek-flash", 1000), at("b/deepseek-flash", 1090)]), true);
  assert.equal(
    mayMixVersions([at("a/opus-5.5", 1000), at("b/opus-5.5", 1003), at("c/opus-5.5", 0)]),
    false,
  );
  assert.equal(mayMixVersions([at("a/opus-5.6", 1000), at("b/opus-5.5", 900)]), false);
});

const BACKOFF = 4000;

function setup(strategy: Route["strategy"], names = ["a", "b", "c"], extra: object = {}) {
  const clock = { now: 1_000_000, random: 0 };
  const disabled = new Set<string>();
  const usable = (ref: string) => !disabled.has(ref);
  const router = createRouter({
    cooldownMs: 60_000,
    now: () => clock.now,
    random: () => clock.random,
    ...extra,
  });
  const route = (alias: string): Route => ({
    strategy,
    targets: names.map((name) => ({ id: `${alias}@${name}/m`, ref: `${name}/m` })),
  });
  router.setRoutes(new Map(["x", "y"].map((alias) => [alias, route(alias)])));
  return {
    clock,
    disabled,
    router,
    use: (session: string, alias = "x") => router.resolve(session, alias, usable)?.ref[0],
    fail: (
      session: string,
      name: string,
      attempt = 2,
      { retryable = true, retryAfterMs }: { retryable?: boolean; retryAfterMs?: number } = {},
    ) =>
      router.fail({
        sessionID: session,
        targetID: `x@${name}/m`,
        attempt,
        retryable,
        backoffMs: BACKOFF,
        retryAfterMs,
        usable,
      }),
  };
}

test("fallback: order, stickiness and shared cooldown", () => {
  const { clock, use, fail } = setup("fallback");
  assert.equal(use("s1"), "a");
  assert.equal(use("s2"), "a");
  assert.equal(fail("s1", "a"), 0);
  assert.equal(use("s1"), "b");
  assert.equal(use("s3"), "b", "a new session avoids the cooling target");
  assert.equal(use("s4", "y"), "b", "another alias shares the cooldown");
  assert.equal(use("s2"), "a", "a session stays until its own request fails");
  clock.now += 60_000;
  assert.equal(use("s1"), "b", "stays after the first target recovers");
  assert.equal(use("s5"), "a");
});

test("balance: chosen per session among ready targets", () => {
  const { clock, use, fail } = setup("balance");
  clock.random = 0.99;
  assert.equal(use("s1"), "c");
  clock.random = 0;
  assert.equal(use("s1"), "c");
  assert.equal(use("s2"), "a");
  fail("s2", "a");
  assert.equal(use("s2"), "b");
  clock.random = 0.99;
  assert.equal(use("s3"), "c");
});

test("each target is tried once per failure sequence", () => {
  const { clock, use, fail } = setup("fallback");
  use("s");
  assert.equal(fail("s", "a", 2), 0);
  assert.equal(use("s"), "b");
  assert.equal(fail("s", "b", 3), 0);
  assert.equal(use("s"), "c");
  clock.now += 1000;
  assert.equal(fail("s", "c", 4), BACKOFF);
  assert.equal(use("s"), "a", "OpenCode's own retry uses the target that is ready soonest");
  assert.equal(fail("s", "a", 5), BACKOFF);
  assert.equal(use("s"), "b");
  assert.equal(fail("s", "b", 2), 0, "a new request starts a new sequence");
});

test("a target that fails again without a new resolve is not retried at once", () => {
  const { use, fail } = setup("fallback");
  use("s");
  assert.equal(fail("s", "a", 2), 0);
  assert.equal(fail("s", "a", 3), undefined);
});

test("a target that can't recover doesn't end a sequence that another one can", () => {
  const { use, fail } = setup("fallback");
  const signedOut = { retryable: false };
  use("s");
  assert.equal(fail("s", "a", 2, signedOut), 0);
  use("s");
  assert.equal(fail("s", "b", 3), 0);
  use("s");
  assert.equal(fail("s", "c", 4, signedOut), BACKOFF);
  assert.equal(use("s"), "b", "not the signed-out one that is ready soonest");
  assert.equal(fail("s", "b", 5, signedOut), undefined, "none can recover");
});

test("after every target failed, the wait is the next one's, not the last one's", () => {
  const { use, fail } = setup("fallback", ["a", "b"]);
  use("s");
  assert.equal(fail("s", "a", 2, { retryAfterMs: 90_000 }), 0);
  use("s");
  assert.equal(fail("s", "b", 3, { retryAfterMs: 600_000 }), 90_000);
  assert.equal(use("s"), "a");
});

test("an untried target is used even while it cools down", () => {
  const { use, fail } = setup("fallback", ["a", "b"]);
  fail("other", "b");
  use("s");
  assert.equal(fail("s", "a"), 0);
  assert.equal(use("s"), "b");
});

test("disabled sources are never chosen", () => {
  for (const strategy of ["fallback", "balance"] as const) {
    const { router, use, disabled } = setup(strategy, ["a", "b"]);
    disabled.add("a/m");
    assert.equal(use("s1"), "b", strategy);
    disabled.add("b/m");
    assert.equal(use("s1"), undefined, "disabled while the session uses it");
    disabled.delete("a/m");
    assert.equal(use("s1"), "a", "enabled again");
    assert.equal(
      router.resolve("s2", "missing", () => true),
      undefined,
    );
  }
});

test("a disabled source doesn't count as another target", () => {
  const { use, fail, disabled } = setup("fallback");
  use("s");
  disabled.add("b/m");
  assert.equal(fail("s", "a", 2), 0);
  assert.equal(use("s"), "c");
  assert.equal(fail("s", "c", 3), BACKOFF);
  assert.equal(use("s"), "a", "not the untried but disabled one");
});

test("an only target that is disabled leaves nothing, even while others cool down", () => {
  const { use, fail, disabled } = setup("fallback", ["a"]);
  disabled.add("a/m");
  assert.equal(use("s"), undefined);
  assert.equal(fail("s", "a"), undefined);
});
test("retry-after extends the cooldown, up to 15 minutes", () => {
  const { clock, use, fail } = setup("fallback", ["a", "b"]);
  fail("s", "a", 2, { retryAfterMs: 5 * 60_000 });
  clock.now += 5 * 60_000 - 1;
  assert.equal(use("new1"), "b");
  clock.now += 1;
  assert.equal(use("new2"), "a");
  fail("s", "a", 2, { retryAfterMs: 7 * DAY });
  clock.now += 15 * 60_000;
  assert.equal(use("new3"), "a");
});

test("changed routes, unknown models and one target", () => {
  const { router, use, fail } = setup("fallback", ["a"]);
  assert.equal(
    router.resolve("s", "x@a/m", () => true),
    undefined,
  );
  assert.equal(fail("s", "zzz"), undefined);
  use("s");
  assert.equal(fail("s", "a"), BACKOFF);
  assert.equal(use("s"), "a");
  router.setRoutes(
    new Map([["x", { strategy: "fallback", targets: [{ id: "x@b/m", ref: "b/m" }] }]]),
  );
  assert.equal(use("s"), "b", "a target that disappeared is replaced");
});

test("session state is bounded, oldest first", () => {
  const { clock, use } = setup("balance", ["a", "b"], { maxSessions: 2 });
  use("s1");
  use("s2");
  use("s1");
  use("s3");
  clock.random = 0.99;
  assert.equal(use("s1"), "a", "recently used, kept");
  assert.equal(use("s2"), "b", "dropped, picked again");
});

test("errors: provider failures switch, request failures don't", () => {
  for (const type of [
    "rate-limit",
    "quota",
    "auth",
    "internal",
    "transport",
    "timeout",
    "chatgpt-limit",
    "go-limit",
  ])
    assert.equal(shouldSwitch({ type: `provider.${type}` }, false), true, type);
  for (const type of ["invalid-request", "content-filter", "unsupported-operation"])
    assert.equal(shouldSwitch({ type: `provider.${type}`, status: 400 }, true), false, type);
  assert.equal(shouldSwitch({ type: "provider.invalid-request", status: 404 }, false), true);
  assert.equal(shouldSwitch({ type: "provider.new" }, true), true);
  assert.equal(shouldSwitch({ type: "provider.new" }, false), false);
});

type Info = Parameters<typeof targetFields>[0];
const info = (extra: object) =>
  ({
    id: "m",
    modelID: "real",
    providerID: "p",
    name: "M",
    family: "claude-opus",
    capabilities: {
      tools: true,
      input: ["text", "image", "pdf"],
      output: ["text"],
      temperature: true,
    },
    variants: [{ id: "low" }, { id: "high", settings: { effort: "high" } }],
    limit: { context: 1000, input: 5000, output: 100 },
    time: { released: 1 },
    cost: [],
    status: "active",
    enabled: true,
    ...extra,
  }) as unknown as Info;

test("models: the alias is safe for every target", () => {
  const fields = aliasFields("Smart", [
    info({}),
    info({
      family: "gpt",
      capabilities: {
        tools: false,
        freeform: ["text"],
        input: ["text", "image"],
        output: ["text"],
        temperature: false,
      },
      variants: [{ id: "high" }, { id: "max" }],
      limit: { context: 2000, input: 800, output: 50 },
    }),
  ]);
  assert.deepEqual(fields.limit, { context: 1000, input: 800, output: 50 });
  assert.deepEqual(fields.capabilities, {
    tools: false,
    freeform: [],
    input: ["text", "image"],
    output: ["text"],
    temperature: false,
  });
  assert.deepEqual(fields.variants, [{ id: "high" }]);
  assert.equal(fields.family, undefined);
});

test("models: a target's ID is its own and keeps the real model ID", () => {
  const ids = ["copilot/claude-opus-5.6", "openrouter/anthropic/claude-opus-5.6"].map((ref) =>
    targetID("opus", ref),
  );
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every((id) => id.includes("claude-opus-5.6")));
});

test("models: a target is a hidden copy that names its real provider", () => {
  const fields = targetFields(
    info({
      experimental: { speed: { base: "m", id: "fast", faster: true }, defaultVariant: "high" },
    }),
    "provider-package",
  );
  assert.equal(fields.modelID, "real");
  assert.equal(fields.enabled, false);
  assert.equal(fields.package, "provider-package");
  assert.equal(targetFields(info({ package: "own" }), "provider-package").package, "own");
  assert.deepEqual(fields.experimental, { defaultVariant: "high", providerOverride: { id: "p" } });
  assert.equal("id" in fields || "providerID" in fields, false);
});
