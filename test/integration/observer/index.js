import { appendFileSync } from "node:fs";
import { Model, Plugin, Provider } from "@opencode/plugin";

const HOOKS = [
  "context",
  "title",
  "compaction",
  "generate",
  "model.request",
  "http.request",
  "http.response",
  "retry",
];

/**
 * Adds the fake providers the way OpenCode's own provider plugins do, writes down which hooks run for which scope, and
 * adds a tool that counts its runs.
 */
export default Plugin.define({
  id: "observer",
  async setup(ctx) {
    const write = (entry) => appendFileSync(process.env.OBSERVED, `${JSON.stringify(entry)}\n`);
    const { providers } = ctx.options;
    await ctx.integration.transform((editor) => {
      for (const { id, login } of providers)
        if (login)
          editor.method.update({ integrationID: id, method: { type: "key", label: "Key" } });
    });
    await ctx.provider.transform((editor) => {
      for (const { id, login, models, ...info } of providers) {
        const providerID = Provider.ID.make(id);
        editor.add({
          info: {
            ...Provider.Info.empty(providerID),
            ...info,
            name: id,
            ...(login ? { integrationID: id } : { activation: "enabled" }),
          },
          models: models.map((model) => ({
            ...Model.Info.default(providerID, Model.ID.make(model.id)),
            ...model,
          })),
        });
      }
    });
    for (const scope of [undefined, "alias", ...providers.map(({ id }) => id)])
      for (const hook of HOOKS)
        await ctx.session.hook(
          hook,
          (event) => {
            write({
              hook,
              scope,
              sessionID: event.sessionID,
              model: event.model.id,
              providerID: event.model.providerID,
              servedBy: event.servedBy,
              error: event.error?.type,
              attempt: event.attempt,
            });
            if (!scope && hook === "model.request") event.headers["x-kind"] = event.kind;
          },
          scope && { providerID: scope },
        );
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "tally",
        description: "Counts",
        input: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
        options: { codemode: false },
        execute: async ({ label }) => {
          write({ tool: label });
          return { content: `tally-result-${label}` };
        },
      });
    });
  },
});
