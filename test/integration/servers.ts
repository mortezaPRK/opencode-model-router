import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** What a fake provider does with one request. Without `status` it streams a reply in its own protocol. */
export interface Reply {
  text?: string;
  reasoning?: string;
  tool?: { name: string; input: object };
  /** Drops the connection: right after the text, or after a completed tool call but before the end of the reply. */
  cut?: boolean;
  finish?: "content-filter";
  status?: number;
  error?: object;
  headers?: Record<string, string>;
  delayMs?: number;
  /** Reported by `messages` only. */
  inputTokens?: number;
}

export interface Hit {
  provider: string;
  at: number;
  path: string;
  headers: Record<string, string>;
  body: any;
  raw: string;
  kind: "chat" | "title" | "compaction";
  reply: Reply;
}

export type Protocol = "messages" | "chat" | "responses";

/** Starts every signature, encrypted item and response ID a provider makes, so they can be traced between providers. */
const native = (provider: string) => `native-${provider}-`;

export class FakeProvider {
  readonly hits: Hit[] = [];
  /** Broken expectations about any request, whatever the test looks at. */
  readonly violations: string[] = [];
  respond: (hit: Hit) => Reply = () => ({});
  readonly key: string;
  readonly tenant: string;
  #server = createServer((request, response) => void this.#handle(request, response));
  #next = 0;
  readonly id: string;
  readonly protocol: Protocol;
  others: FakeProvider[] = [];
  /** Accepted besides its own wire IDs, which name the provider. */
  catalogModel?: string;

  constructor(id: string, protocol: Protocol) {
    this.id = id;
    this.protocol = protocol;
    this.key = `key-of-${id}`;
    this.tenant = `tenant-of-${id}`;
  }

  async listen(port = 0) {
    await new Promise<void>((resolve) => this.#server.listen(port, "127.0.0.1", resolve));
  }

  get port() {
    return (this.#server.address() as AddressInfo).port;
  }

  get baseURL() {
    return `http://127.0.0.1:${this.port}/${this.id}/v1`;
  }

  async close() {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  async #handle(request: IncomingMessage, response: ServerResponse) {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const headers = Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [name, String(value)]),
    );
    if (headers.upgrade) {
      // OpenAI's plugin tries a WebSocket first. Refused, it falls back to HTTP.
      if (headers.authorization !== `Bearer ${this.key}`)
        this.violations.push(`${this.id} (websocket): key ${headers.authorization}`);
      return void response.writeHead(426).end();
    }
    const body = JSON.parse(raw);
    const kind = raw.includes("Here is the first message of the conversation")
      ? "title"
      : headers["x-kind"] === "compaction"
        ? "compaction"
        : "chat";
    const hit: Hit = {
      provider: this.id,
      at: Date.now(),
      path: request.url!,
      headers,
      body,
      raw,
      kind,
      reply: {},
    };
    this.#check(hit);
    hit.reply = this.respond(hit);
    this.hits.push(hit);
    if (hit.reply.delayMs) await new Promise((resolve) => setTimeout(resolve, hit.reply.delayMs));
    if (hit.reply.status) {
      response.writeHead(hit.reply.status, {
        "content-type": "application/json",
        ...hit.reply.headers,
      });
      const error = hit.reply.error ?? { message: `${this.id} answered ${hit.reply.status}` };
      response.end(JSON.stringify({ type: "error", error }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const events = this.#stream(hit.reply, body.model);
    for (const event of events) response.write(event);
    if (!hit.reply.cut) return void response.end();
    // Let the client read what was sent before the connection breaks.
    await new Promise((resolve) => setTimeout(resolve, 100));
    response.destroy();
  }

  #check(hit: Hit) {
    const problems: string[] = [];
    const path = {
      messages: "/messages",
      chat: "/chat/completions",
      responses: "/responses",
    }[this.protocol];
    if (hit.path !== `/${this.id}/v1${path}`) problems.push(`path ${hit.path}`);
    const sent = hit.headers["x-api-key"] ?? hit.headers.authorization?.replace("Bearer ", "");
    if (sent !== this.key) problems.push(`key ${sent}`);
    if (hit.headers["x-tenant"] !== this.tenant) problems.push(`tenant ${hit.headers["x-tenant"]}`);
    if (hit.body.model !== this.catalogModel && !hit.body.model?.startsWith(`${this.id}-wire-`))
      problems.push(`model ${hit.body.model}`);
    const everything = JSON.stringify(hit.headers) + hit.raw;
    for (const other of this.others)
      for (const secret of [other.key, other.tenant, native(other.id), `${other.id}-wire-`])
        if (everything.includes(secret)) problems.push(`contains ${secret}`);
    problems.push(...validators[this.protocol](hit.body, native(this.id)));
    this.violations.push(...problems.map((problem) => `${this.id} (${hit.kind}): ${problem}`));
  }

  #stream(reply: Reply, model: string) {
    const id = `${native(this.id)}${++this.#next}`;
    return streams[this.protocol]({ text: "ok", ...reply }, id, model);
  }
}

const sse = (data: object, event?: string) =>
  `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;

const streams: Record<Protocol, (reply: Reply, id: string, model: string) => string[]> = {
  messages(reply, id, model) {
    const events: any[] = [
      {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          usage: { input_tokens: reply.inputTokens ?? 10, output_tokens: 1 },
        },
      },
    ];
    let index = 0;
    const block = (content_block: object, deltas: object[], stop = true) => {
      events.push({ type: "content_block_start", index, content_block });
      for (const delta of deltas) events.push({ type: "content_block_delta", index, delta });
      if (stop) events.push({ type: "content_block_stop", index });
      index++;
    };
    if (reply.reasoning)
      block({ type: "thinking", thinking: "", signature: "" }, [
        { type: "thinking_delta", thinking: reply.reasoning },
        { type: "signature_delta", signature: `${id}-signature` },
      ]);
    block(
      { type: "text", text: "" },
      [{ type: "text_delta", text: reply.text }],
      !reply.cut || !!reply.tool,
    );
    if (reply.tool)
      block({ type: "tool_use", id: `toolu_${id.slice(-3)}`, name: reply.tool.name, input: {} }, [
        { type: "input_json_delta", partial_json: JSON.stringify(reply.tool.input) },
      ]);
    if (!reply.cut)
      events.push(
        {
          type: "message_delta",
          delta: { stop_reason: reply.finish ? "refusal" : reply.tool ? "tool_use" : "end_turn" },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      );
    return events.map((event) => sse(event, event.type));
  },
  chat(reply, id, model) {
    const chunk = (delta: object, finish_reason: string | null = null) =>
      sse({
        id,
        object: "chat.completion.chunk",
        created: 0,
        model,
        choices: [{ index: 0, delta, finish_reason }],
      });
    return [
      ...(reply.reasoning
        ? [
            chunk({
              role: "assistant",
              reasoning_content: reply.reasoning,
              reasoning_opaque: `${id}-opaque`,
            }),
          ]
        : []),
      chunk({ role: "assistant", content: reply.text }),
      ...(reply.tool
        ? [
            chunk({
              tool_calls: [
                {
                  index: 0,
                  // Some hosts use IDs like this, which other protocols reject.
                  id: `functions.${reply.tool.name}:${id.slice(-1)}`,
                  type: "function",
                  function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.input) },
                },
              ],
            }),
          ]
        : []),
      ...(reply.cut
        ? []
        : [
            chunk({}, reply.finish ? "content_filter" : reply.tool ? "tool_calls" : "stop"),
            "data: [DONE]\n\n",
          ]),
    ];
  },
  responses(reply, id, model) {
    const events: any[] = [
      { type: "response.created", response: { id, model, status: "in_progress" } },
    ];
    const output: object[] = [];
    if (reply.reasoning) {
      const item = {
        type: "reasoning",
        id: `rs_${id}`,
        summary: [{ type: "summary_text", text: reply.reasoning }],
        encrypted_content: `${id}-encrypted`,
      };
      events.push(
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, summary: [], encrypted_content: null },
        },
        {
          type: "response.reasoning_summary_part.added",
          item_id: item.id,
          output_index: 0,
          summary_index: 0,
        },
        {
          type: "response.reasoning_summary_text.delta",
          item_id: item.id,
          output_index: 0,
          summary_index: 0,
          delta: reply.reasoning,
        },
        { type: "response.output_item.done", output_index: 0, item },
      );
      output.push(item);
    }
    const message = {
      type: "message",
      id: `msg_${id}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: reply.text, annotations: [] }],
    };
    const at = output.length;
    events.push(
      {
        type: "response.output_item.added",
        output_index: at,
        item: { ...message, status: "in_progress", content: [] },
      },
      {
        type: "response.output_text.delta",
        item_id: message.id,
        output_index: at,
        content_index: 0,
        delta: reply.text,
      },
    );
    if (!reply.cut || reply.tool)
      events.push({ type: "response.output_item.done", output_index: at, item: message });
    output.push(message);
    if (reply.tool) {
      const item = {
        type: "function_call",
        id: `fc_${id}`,
        call_id: `call_${id.slice(-3)}`,
        name: reply.tool.name,
        arguments: JSON.stringify(reply.tool.input),
        status: "completed",
      };
      events.push(
        {
          type: "response.output_item.added",
          output_index: at + 1,
          item: { ...item, arguments: "", status: "in_progress" },
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: item.id,
          output_index: at + 1,
          delta: item.arguments,
        },
        { type: "response.output_item.done", output_index: at + 1, item },
      );
      output.push(item);
    }
    const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
    if (!reply.cut)
      events.push(
        reply.finish
          ? {
              type: "response.incomplete",
              response: {
                id,
                model,
                status: "incomplete",
                incomplete_details: { reason: "content_filter" },
                output,
                usage,
              },
            }
          : {
              type: "response.completed",
              response: { id, model, status: "completed", output, usage },
            },
      );
    return events.map((event) => sse(event, event.type));
  },
};

/** The parts of each protocol that a history from another protocol could break. */
const validators: Record<Protocol, (body: any, own: string) => string[]> = {
  messages(body, own) {
    const problems: string[] = [];
    let open: string[] = [];
    let previous = "";
    for (const message of body.messages) {
      const content =
        typeof message.content === "string"
          ? [{ type: "text", text: message.content }]
          : message.content;
      if (message.role === "system") continue;
      previous = message.role;
      const results = content.filter((part: any) => part.type === "tool_result");
      if (
        open.toSorted().join() !==
        results
          .map((part: any) => part.tool_use_id)
          .toSorted()
          .join()
      )
        problems.push(`tool calls [${open}] don't match results`);
      open = [];
      for (const part of content) {
        if (
          !["text", "thinking", "tool_use", "tool_result", "image", "document"].includes(part.type)
        )
          problems.push(`content type ${part.type}`);
        if (part.type === "text" && !part.text) problems.push("empty text");
        if (part.type === "thinking" && !part.signature?.startsWith(own))
          problems.push(`signature ${part.signature}`);
        if (part.type !== "tool_use") continue;
        open.push(part.id);
        if (!/^[a-zA-Z0-9_-]+$/.test(part.id)) problems.push(`tool ID ${part.id}`);
        if (typeof part.input !== "object") problems.push("tool input isn't an object");
      }
    }
    if (open.length) problems.push(`no result for ${open}`);
    if (previous !== "user") problems.push(`ends with ${previous}`);
    return problems;
  },
  chat(body, own) {
    const problems: string[] = [];
    let open: string[] = [];
    for (const message of body.messages) {
      if (message.reasoning_opaque && !message.reasoning_opaque.startsWith(own))
        problems.push(`opaque reasoning ${message.reasoning_opaque}`);
      if (message.role === "tool") {
        if (!open.includes(message.tool_call_id))
          problems.push(`stray result ${message.tool_call_id}`);
        open = open.filter((id) => id !== message.tool_call_id);
        continue;
      }
      if (open.length) problems.push(`no result for ${open}`);
      open = (message.tool_calls ?? []).map((call: any) => call.id);
      const parts = Array.isArray(message.content) ? message.content : [];
      for (const part of parts)
        if (!["text", "image_url"].includes(part.type)) problems.push(`content type ${part.type}`);
      for (const call of message.tool_calls ?? []) JSON.parse(call.function.arguments);
    }
    if (open.length) problems.push(`no result for ${open}`);
    return problems;
  },
  responses(body, own) {
    const problems: string[] = [];
    const calls = new Set<string>();
    const types = ["message", "function_call", "function_call_output", "reasoning"];
    for (const item of body.input) {
      const type = item.type ?? "message";
      if (!types.includes(type)) problems.push(`item type ${type}`);
      if (type === "reasoning" && !item.encrypted_content?.startsWith(own))
        problems.push(`reasoning ${item.encrypted_content}`);
      if (type === "function_call") calls.add(item.call_id);
      if (type === "function_call_output" && !calls.delete(item.call_id))
        problems.push(`stray result ${item.call_id}`);
      if (item.call_id?.length > 64) problems.push(`long call ID ${item.call_id}`);
    }
    if (calls.size) problems.push(`no result for ${[...calls]}`);
    return problems;
  },
};
