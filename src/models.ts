import type { Model } from "@opencode/plugin";

type Info = Model.Info;
export const ALIAS_PROVIDER = "alias";

/**
 * One fixed ID per target, so an ID never changes provider and OpenCode never replays one provider's signed reasoning to
 * another. It contains the real model ID because OpenCode picks system prompts and edit tools by looking for names such
 * as "claude" in the ID.
 */
export const targetID = (alias: string, ref: string) => `${alias}@${ref}`;

/**
 * The hidden copy of a real model. All knowledge of the OpenCode core patch lives here: `experimental.providerOverride`
 * makes core serve the model with the real provider's login, endpoint, headers, settings and hooks. `providerPackage` is
 * that provider's default, for models that don't name a package.
 */
export function targetFields(source: Info, providerPackage: string | undefined) {
  const { id: _id, providerID, experimental, ...rest } = source;
  // `speed.base` names a model of the source's provider, which doesn't exist here.
  const { speed: _speed, ...kept } = experimental ?? {};
  const modelPackage = source.package ?? providerPackage;
  return {
    ...rest,
    ...(modelPackage ? { package: modelPackage } : {}),
    experimental: { ...kept, providerOverride: { id: providerID } },
    enabled: false,
  };
}

/** The visible model promises only what every target can do. */
export function aliasFields(name: string, targets: readonly [Info, ...Info[]]) {
  const [first] = targets;
  const shared = <Value>(select: (model: Info) => readonly Value[]) =>
    select(first).filter((value) => targets.every((target) => select(target).includes(value)));
  const smallest = (select: (model: Info) => number) => Math.min(...targets.map(select));
  const temperature = targets.map((target) => target.capabilities.temperature);
  return {
    name,
    ...(targets.every((target) => target.family === first.family) && first.family
      ? { family: first.family }
      : {}),
    capabilities: {
      tools: targets.every((target) => target.capabilities.tools),
      freeform: shared((model) => model.capabilities.freeform ?? []),
      input: shared((model) => model.capabilities.input),
      output: shared((model) => model.capabilities.output),
      ...(temperature.includes(undefined) ? {} : { temperature: temperature.every(Boolean) }),
    },
    // IDs only. The target brings its own settings for the chosen variant.
    variants: shared((model) => model.variants.map((variant) => variant.id)).map((id) => ({ id })),
    limit: {
      context: smallest((model) => model.limit.context),
      ...(targets.some((target) => target.limit.input !== undefined)
        ? {
            input: smallest((model) =>
              Math.min(model.limit.input ?? Infinity, model.limit.context),
            ),
          }
        : {}),
      output: smallest((model) => model.limit.output),
    },
    time: first.time,
    cost: first.cost,
    status: first.status,
    enabled: true,
  };
}
