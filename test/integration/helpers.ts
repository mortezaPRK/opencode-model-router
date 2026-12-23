import type { FakeProvider, Hit, Reply } from "./servers.ts";
import { spell } from "./setup.ts";

export type Name = "ant" | "cha" | "res";
/** Every provider gets to be first, second and last. */
export const ORDERS: [Name, Name, Name][] = [
  ["ant", "cha", "res"],
  ["cha", "res", "ant"],
  ["res", "ant", "cha"],
];

export const refs = (family: string, order: readonly Name[] = ORDERS[0]!) =>
  order.map((id) => `${id}/${spell[id]!(family)}`);

export const names = (hits: Hit[]) => hits.map((hit) => hit.provider);

export const history = (hit: Hit) => JSON.stringify(hit.body.messages ?? hit.body.input);

export const texts = (message: any): string =>
  message.content
    .filter((part: any) => part.type === "text")
    .map((part: any) => part.text)
    .join("");

export const assistants = async (session: { messages: () => Promise<any[]> }) =>
  (await session.messages()).filter((message) => message.type === "assistant");

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fails the first request that mentions `token` and answers every other one. */
export function failOnce(provider: FakeProvider, token: string, failure: Reply) {
  let failed = false;
  provider.respond = (hit) => {
    if (failed || !hit.raw.includes(token)) return {};
    failed = true;
    return failure;
  };
}
