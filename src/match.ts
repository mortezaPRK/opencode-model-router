import type { AliasOptions } from "./options.ts";

/** The parts of a catalog model that matching reads. */
export interface Candidate {
  readonly providerID: string;
  readonly id: string;
  readonly type?: string | undefined;
  readonly enabled: boolean;
  readonly time: { readonly released: number };
}

/**
 * The key two providers' IDs for the same model share: `anthropic/claude-opus-5.5`, `us.anthropic.claude-opus-5-5` and
 * `claude-opus-5-5@default` all become `claude-opus-5-5`. Only provider decoration is removed. Dates, `-fast`, `-pro`,
 * `:free` and the like stay, because they name something different.
 */
export function modelKey(id: string) {
  return id
    .toLowerCase()
    .replace(/^.*\//, "")
    .replace(/^(?:[a-z]+\.)+(?=[a-z])/, "")
    .replace(/-v\d+:\d+$/, "")
    .replace(/@default$/, "")
    .replace(/[._]/g, "-");
}

export const refOf = (model: Pick<Candidate, "providerID" | "id">) =>
  `${model.providerID}/${model.id}`;

/** The alias's targets among the connected models, in preference order. */
export function findTargets<Model extends Candidate>(
  source: AliasOptions["source"],
  models: readonly Model[],
): Model[] {
  const usable = models.filter((model) => model.enabled && (model.type ?? "chat") === "chat");
  if (source.type === "targets")
    return source.refs.flatMap((ref) => usable.find((model) => refOf(model) === ref) ?? []);
  const { providers } = source;
  const allowed = providers
    ? providers.flatMap((provider) => usable.filter((model) => model.providerID === provider))
    : usable;
  // `id`, not `modelID`: a faster, pricier tier such as gpt-6.1-sol-fast shares its modelID with the standard one.
  return [...new Set(source.ids.map(modelKey))].flatMap((key) =>
    allowed.filter((model) => modelKey(model.id) === key),
  );
}

const RELEASE_SPREAD_MS = 45 * 24 * 60 * 60 * 1000;

/** Whether release dates suggest that one ID names different versions at different providers. */
export function mayMixVersions(targets: readonly Candidate[]) {
  return Object.values(Object.groupBy(targets, (target) => modelKey(target.id))).some((group) => {
    const dates = (group ?? []).map((target) => target.time.released).filter((date) => date > 0);
    return dates.length > 1 && Math.max(...dates) - Math.min(...dates) > RELEASE_SPREAD_MS;
  });
}
