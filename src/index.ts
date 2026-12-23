import { Model, Plugin, Provider } from "@opencode/plugin";
import { shouldSwitch } from "./errors.ts";
import { findTargets, mayMixVersions, refOf } from "./match.ts";
import { ALIAS_PROVIDER, aliasFields, targetFields, targetID } from "./models.ts";
import { parseOptions } from "./options.ts";
import { createRouter, type Route } from "./router.ts";

// OpenCode sets the plugin up once per location. Rate limits belong to the account, so all of them share this.
const cooldowns = new Map<string, number>();

export default Plugin.define({
  id: "model-router",
  async setup(ctx) {
    const options = parseOptions(ctx.options);
    if (options.aliases.size === 0) return;
    const router = createRouter({ cooldownMs: options.cooldownMs, cooldowns });
    const warned = new Set<string>();
    const warn = (message: string) => {
      if (warned.has(message)) return;
      warned.add(message);
      console.warn(`[model-router] ${message}`);
    };

    const providerID = Provider.ID.make(ALIAS_PROVIDER);
    await ctx.provider.transform((editor) => {
      editor.add({
        info: { ...Provider.Info.empty(providerID), name: "Alias", activation: "enabled" },
        models: [],
      });
    });

    // Model transforms run after every provider transform and see only available providers. They rerun when that changes,
    // so routes hold only targets that exist. Built-in provider plugins have already adjusted the models copied here.
    await ctx.model.transform((editor) => {
      const models = editor.list().filter((model) => model.providerID !== ALIAS_PROVIDER);
      const routes = new Map<string, Route>();
      for (const [alias, { name, strategy, source }] of options.aliases) {
        const [first, ...others] = findTargets(source, models);
        if (!first) {
          warn(`${alias}: no connected provider has a matching model`);
          continue;
        }
        const targets = [first, ...others] as const;
        if (source.type === "match" && mayMixVersions(targets))
          warn(
            `${alias}: release dates differ, so these may be different versions: ${targets.map(refOf).join(", ")}`,
          );
        for (const target of targets)
          editor.update(ALIAS_PROVIDER, targetID(alias, refOf(target)), (draft) => {
            Object.assign(
              draft,
              targetFields(target, editor.provider.get(target.providerID)?.provider.package),
            );
          });
        editor.update(ALIAS_PROVIDER, alias, (draft) => {
          Object.assign(draft, aliasFields(name, targets));
        });
        routes.set(alias, {
          strategy,
          targets: targets.map((target) => ({
            id: targetID(alias, refOf(target)),
            ref: refOf(target),
          })),
        });
      }
      router.setRoutes(routes);
    });

    // Config can disable a model after the transform above has copied it. The final list holds only enabled models of
    // available providers, so it decides on every request. If it can't be read, no target is used.
    const usableModels = async () => {
      const models = await ctx.model.list().catch((error: unknown) => {
        console.warn("[model-router] couldn't read the model list", error);
        return { data: [] };
      });
      const refs = new Set(models.data.map(refOf));
      return (ref: string) => refs.has(ref);
    };

    await ctx.session.hook("experimental.model.resolve", async (event) => {
      if (event.model.providerID !== ALIAS_PROVIDER) return;
      const target = router.resolve(event.sessionID, event.model.id, await usableModels());
      if (!target)
        throw new Error(
          `${ALIAS_PROVIDER}/${event.model.id} has no usable target: its models are disabled or their providers aren't connected`,
        );
      // The variant stays: the alias offers only variants that every target has.
      event.model = { ...event.model, id: Model.ID.make(target.id) };
    });

    await ctx.session.hook("retry", async (event) => {
      if (
        event.model.providerID !== ALIAS_PROVIDER ||
        !shouldSwitch(event.error, event.decision.retry)
      )
        return;
      const { decision, attempt } = event;
      const { retryAfterMs } = event.error;
      const delay = router.fail({
        sessionID: event.sessionID,
        targetID: event.model.id,
        attempt,
        retryable: decision.retry,
        // OpenCode's delay includes this target's retry-after, which doesn't matter when the next try is elsewhere.
        backoffMs:
          decision.retry && retryAfterMs === undefined
            ? decision.delay
            : Math.min(1000 * 2 ** (attempt - 1), 10_000),
        retryAfterMs,
        usable: await usableModels(),
      });
      // OpenCode still limits the number of retries.
      if (delay !== undefined) event.decision = { retry: true, delay };
    });
  },
});
