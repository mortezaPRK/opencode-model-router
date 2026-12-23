export type Strategy = "fallback" | "balance";

export interface AliasOptions {
  readonly name: string;
  readonly strategy: Strategy;
  /** Explicit `provider/model` refs in order, or model IDs to look for in connected providers. */
  readonly source:
    | { readonly type: "targets"; readonly refs: readonly string[] }
    | {
        readonly type: "match";
        readonly ids: readonly string[];
        readonly providers?: readonly string[];
      };
}

export interface Options {
  readonly cooldownMs: number;
  readonly aliases: ReadonlyMap<string, AliasOptions>;
}

const DEFAULT_COOLDOWN_SECONDS = 60;
const COPILOT_AUTO = "github-copilot/auto";

/** Throws with the offending path, so a bad config stops the plugin instead of half-working. */
export function parseOptions(input: unknown): Options {
  const root = record(input ?? {}, "options");
  known(root, ["cooldown", "models"], "options");
  const cooldown = root.cooldown ?? DEFAULT_COOLDOWN_SECONDS;
  if (typeof cooldown !== "number" || !Number.isFinite(cooldown) || cooldown < 0)
    throw new Error("options.cooldown must be a number of seconds, 0 or more");
  const aliases = new Map<string, AliasOptions>();
  for (const [id, value] of Object.entries(record(root.models ?? {}, "options.models"))) {
    if (!/^[\w.-]+$/.test(id))
      throw new Error(`options.models: "${id}" may only contain letters, digits, ".", "_", "-"`);
    aliases.set(id, parseAlias(id, value));
  }
  return { cooldownMs: cooldown * 1000, aliases };
}

function parseAlias(id: string, input: unknown): AliasOptions {
  const path = `options.models.${id}`;
  const alias = record(input, path);
  known(alias, ["name", "strategy", "targets", "match", "providers"], path);
  const name = alias.name ?? id;
  if (typeof name !== "string") throw new Error(`${path}.name must be a string`);
  const strategy = alias.strategy ?? "fallback";
  if (strategy !== "fallback" && strategy !== "balance")
    throw new Error(`${path}.strategy must be "fallback" or "balance"`);
  if ((alias.targets === undefined) === (alias.match === undefined))
    throw new Error(`${path} needs either "targets" or "match"`);

  if (alias.targets !== undefined) {
    if (alias.providers !== undefined) throw new Error(`${path}.providers only applies to "match"`);
    const refs = strings(alias.targets, `${path}.targets`);
    for (const ref of refs)
      if (!/^[^/#]+\/[^#]+$/.test(ref))
        throw new Error(`${path}.targets: "${ref}" must look like "provider/model"`);
    if (refs.includes(COPILOT_AUTO))
      throw new Error(
        `${path}.targets: ${COPILOT_AUTO} can't be a target, because Copilot chooses its model itself`,
      );
    return { name, strategy, source: { type: "targets", refs } };
  }
  const ids = strings(
    typeof alias.match === "string" ? [alias.match] : alias.match,
    `${path}.match`,
  );
  if (ids.some((id) => /^(?:.*\/)?auto$/i.test(id)))
    throw new Error(`${path}.match: "auto" can't be matched, because it isn't one specific model`);
  const providers =
    alias.providers === undefined ? undefined : strings(alias.providers, `${path}.providers`);
  return { name, strategy, source: { type: "match", ids, ...(providers ? { providers } : {}) } };
}

function record(input: unknown, path: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error(`${path} must be an object`);
  return input as Record<string, unknown>;
}

function strings(input: unknown, path: string): string[] {
  if (
    !Array.isArray(input) ||
    input.length === 0 ||
    !input.every((item) => typeof item === "string" && item !== "")
  )
    throw new Error(`${path} must be a non-empty list of strings`);
  return [...new Set(input as string[])];
}

function known(input: Record<string, unknown>, keys: readonly string[], path: string) {
  const unknown = Object.keys(input).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new Error(`${path}: unknown option "${unknown}"`);
}
