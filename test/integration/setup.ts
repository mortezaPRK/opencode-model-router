import { join } from "node:path";
import { ROUTER, startOpenCode } from "./opencode.ts";
import { FakeProvider, type Protocol } from "./servers.ts";

/** `claude-x-5.6` as each provider spells it. */
export const spell: Record<string, (family: string, version?: string) => string> = {
  ant: (family, version = "5.6") => `claude-${family}-${version.replace(".", "-")}`,
  cha: (family, version = "5.6") => `anthropic/claude-${family}-${version}`,
  res: (family, version = "5.6") => `us.anthropic.claude-${family}-${version.replace(".", "-")}`,
};

const packages: Record<Protocol, string> = {
  messages: "@opencode/ai/providers/anthropic",
  chat: "@opencode/ai/providers/openai-compatible",
  responses: "@opencode/ai/providers/openai/responses",
};

/** Waits for a change that OpenCode makes in the background. */
export async function until(condition: () => Promise<boolean> | boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Every test uses its own model family, so that cooldowns don't reach another test. */
export async function setup(input: {
  families: readonly string[];
  aliases: Record<string, object>;
  cooldown?: number;
  config?: object | ((providers: Record<"ant" | "cha" | "res", FakeProvider>) => object);
  env?: Record<string, string>;
  /** Extra model fields per provider. */
  model?: Record<string, object>;
}) {
  const providers = {
    ant: new FakeProvider("ant", "messages"),
    cha: new FakeProvider("cha", "chat"),
    res: new FakeProvider("res", "responses"),
  };
  const all = Object.values(providers);
  for (const provider of all) {
    provider.others = all.filter((other) => other !== provider);
    await provider.listen();
  }
  const effort = {
    low: { ant: 1000, cha: "low", res: "low" },
    high: { ant: 4000, cha: "high", res: "high" },
  };
  const definitions = all.map((provider) => ({
    id: provider.id,
    package: packages[provider.protocol],
    // `ant` and `cha` sign in with a stored key, `res` brings its own.
    login: provider.id !== "res",
    settings: {
      baseURL: provider.baseURL,
      ...(provider.id === "res" ? { apiKey: provider.key } : {}),
    },
    headers: { "x-tenant": provider.tenant },
    models: input.families.flatMap((family) =>
      ["5.6", "5.5"].map((version) => {
        const id = spell[provider.id]!(family, version);
        return {
          id,
          modelID: `${provider.id}-wire-${id}`,
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 200_000, output: 8000 },
          variants: (["low", "high"] as const).map((name) => ({
            id: name,
            body: { [`${provider.id}-effort`]: effort[name][provider.id as "ant"] },
          })),
          ...input.model?.[provider.id],
        };
      }),
    ),
  }));
  const config = (extra: object = {}) => ({
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
    plugins: [
      { package: join(import.meta.dirname, "observer"), options: { providers: definitions } },
      { package: ROUTER, options: { cooldown: input.cooldown ?? 60, models: input.aliases } },
    ],
    ...(typeof input.config === "function" ? input.config(providers) : input.config),
    ...extra,
  });
  const close = () => Promise.all(all.map((provider) => provider.close()));
  const opencode = await startOpenCode(config(), input.env).catch(async (error) => {
    await close();
    throw error;
  });
  const stop = async () => {
    await opencode.stop();
    await close();
  };
  try {
    // Plugins load in the background after the first request for a project.
    await until(async () => (await opencode.models()).some((id) => id.startsWith("res/")));
    for (const provider of [providers.ant, providers.cha])
      await opencode.api(
        "POST",
        `/api/integration/${provider.id}/connect/key?${opencode.location}`,
        {
          key: provider.key,
        },
      );
    await until(async () => (await opencode.models()).some((id) => id.startsWith("alias/")));
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    opencode,
    ...providers,
    config,
    /** Requests about one session's prompt text, in the order they arrived. */
    hits: (token: string) =>
      all
        .flatMap((provider) => provider.hits)
        .filter((hit) => hit.raw.includes(token))
        .sort((a, b) => a.at - b.at),
    violations: () => all.flatMap((provider) => provider.violations),
    reset: () => {
      for (const provider of all) {
        provider.respond = () => ({});
        provider.hits.length = 0;
        provider.violations.length = 0;
      }
    },
    stop,
  };
}
