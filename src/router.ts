import type { Strategy } from "./options.ts";

export interface Target {
  /** The hidden model's ID under the alias provider. */
  readonly id: string;
  /** The real `provider/model`. Cooldowns use it, so aliases that share a target share its cooldown. */
  readonly ref: string;
}

export interface Route {
  readonly strategy: Strategy;
  readonly targets: readonly Target[];
}

interface SessionState {
  current?: string;
  /** Refs that failed in the current failure sequence. */
  readonly tried: Set<string>;
}

interface Dependencies {
  readonly cooldownMs: number;
  readonly now?: () => number;
  readonly random?: () => number;
  /** When each failed ref may be used again. */
  readonly cooldowns?: Map<string, number>;
  readonly maxSessions?: number;
}

/** A provider's retry-after can ask for days; OpenCode caps its own wait at the same 15 minutes. */
const MAX_COOLDOWN_MS = 15 * 60 * 1000;

export function createRouter({
  cooldownMs,
  now = Date.now,
  random = Math.random,
  cooldowns = new Map(),
  maxSessions = 1000,
}: Dependencies) {
  let routes: ReadonlyMap<string, Route> = new Map();
  // Least recently used first. A dropped session only picks a target again.
  const sessions = new Map<string, SessionState>();

  const session = (sessionID: string, alias: string) => {
    const key = `${sessionID}\n${alias}`;
    const state = sessions.get(key) ?? { tried: new Set<string>() };
    sessions.delete(key);
    sessions.set(key, state);
    if (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value!);
    return state;
  };

  const pick = (route: Route, tried: ReadonlySet<string>) => {
    const untried = route.targets.filter((target) => !tried.has(target.ref));
    const pool = untried.length > 0 ? untried : route.targets;
    const until = (target: Target) => cooldowns.get(target.ref) ?? 0;
    const ready = pool.filter((target) => until(target) <= now());
    if (ready.length === 0)
      return pool.reduce((best, target) => (until(target) < until(best) ? target : best));
    return route.strategy === "balance" ? ready[Math.floor(random() * ready.length)]! : ready[0]!;
  };

  return {
    setRoutes(next: ReadonlyMap<string, Route>) {
      routes = next;
    },

    /** The target that serves this session's next request, or undefined when `alias` isn't an alias. */
    resolve(sessionID: string, alias: string): Target | undefined {
      const route = routes.get(alias);
      if (!route || route.targets.length === 0) return undefined;
      const state = session(sessionID, alias);
      const target =
        route.targets.find((target) => target.ref === state.current) ?? pick(route, state.tried);
      state.current = target.ref;
      return target;
    },

    /**
     * Records that a target failed and says whether the session has another one to try now. `attempt` is the retry
     * hook's: 2 is the first failure of a request, which starts a new failure sequence.
     */
    fail(input: {
      sessionID: string;
      targetID: string;
      attempt: number;
      retryAfterMs?: number | undefined;
    }): boolean {
      for (const [alias, route] of routes) {
        const target = route.targets.find((target) => target.id === input.targetID);
        if (!target) continue;
        const wait = Math.min(Math.max(cooldownMs, input.retryAfterMs ?? 0), MAX_COOLDOWN_MS);
        cooldowns.set(target.ref, now() + wait);
        const state = session(input.sessionID, alias);
        if (state.current === target.ref) delete state.current;
        if (input.attempt <= 2) state.tried.clear();
        // Compaction retries without resolving again, so the same target can fail twice in a row.
        const repeated = state.tried.has(target.ref);
        state.tried.add(target.ref);
        return !repeated && route.targets.some((target) => !state.tried.has(target.ref));
      }
      return false;
    },
  };
}
