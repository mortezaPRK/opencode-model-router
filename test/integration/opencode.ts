import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROUTER = resolve(import.meta.dirname, "../..");

/** A patched OpenCode server that can reach only this machine, with every directory in a temporary folder. */
export async function startOpenCode(config: object, extraEnv: Record<string, string> = {}) {
  const repo = process.env.OPENCODE_REPO;
  if (!repo || !existsSync(join(repo, "packages/cli/src/index.ts")))
    throw new Error("Set OPENCODE_REPO to the patched OpenCode clone");
  const root = realpathSync(await mkdtemp(join(tmpdir(), "model-router-")));
  const project = join(root, "project");
  const dirs = ["home", "data", "config", "cache", "state", "tmp"];
  for (const dir of [...dirs, "project/.opencode"])
    await mkdir(join(root, dir), { recursive: true });
  const preload = execFileSync("bun", ["-p", 'require.resolve("@opentui/solid/preload")'], {
    cwd: join(repo, "packages/cli"),
    encoding: "utf8",
  }).trim();
  await writeFile(join(project, "bunfig.toml"), `preload = [${JSON.stringify(preload)}]\n`);
  const observed = join(root, "observed.jsonl");
  await writeFile(observed, "");
  const configFile = join(project, ".opencode/opencode.json");
  const setConfig = (value: object) =>
    writeFile(
      configFile,
      JSON.stringify({
        update: "disable",
        snapshots: false,
        ...value,
      }),
    );
  await setConfig(config);

  const command = [
    "bun",
    join(repo, "packages/cli/src/index.ts"),
    "serve",
    "--stdio",
    "--port",
    "0",
  ];
  // macOS can also enforce it: no network but loopback, and no reading of the real OpenCode data.
  const home = process.env.HOME!;
  const profile = `(version 1)(allow default)
    (deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))
    (deny file-read* file-write* ${[
      ".local/share/opencode",
      ".local/state/opencode",
      ".config/opencode",
      ".cache/opencode",
    ]
      .map((dir) => `(subpath ${JSON.stringify(join(home, dir))})`)
      .join("")})`;
  const [executable, ...args] =
    process.platform === "darwin" ? ["sandbox-exec", "-p", profile, ...command] : command;
  const env = {
    PATH: process.env.PATH!,
    TERM: "dumb",
    HOME: join(root, "home"),
    OPENCODE_TEST_HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_DB: join(root, "data/opencode.db"),
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_PASSWORD: "test",
    OPENCODE_PRINT_LOGS: "1",
    OBSERVED: observed,
    ...extraEnv,
  };
  const child = spawn(executable!, args, { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] });
  let log = "";
  child.stderr.on("data", (data) => (log += data));
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const stop = async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timer);
    if (process.env.KEEP_LOG) await writeFile(process.env.KEEP_LOG, log);
    await rm(root, { recursive: true, force: true });
  };
  const url = await new Promise<string>((done, fail) => {
    let out = "";
    child.stdout.on("data", (data) => {
      out += data;
      if (out.includes("\n")) done(JSON.parse(out).url);
    });
    child.once("exit", () => fail(new Error(`OpenCode didn't start:\n${out}${log}`)));
  }).catch(async (error) => {
    await stop();
    throw error;
  });

  const api = async (method: string, path: string, body?: object) => {
    const response = await fetch(url + path, {
      method,
      headers: {
        authorization: `Basic ${btoa("opencode:test")}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  const location = `location[directory]=${encodeURIComponent(project)}`;
  return {
    api,
    root,
    location,
    setConfig,
    stop,
    log: () => log,
    /** What the observer plugin saw: hook calls and tool runs. */
    observed: async (): Promise<any[]> =>
      (await readFile(observed, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    models: async (): Promise<string[]> =>
      (await api("GET", `/api/model?${location}`)).data.map(
        (model: any) => `${model.providerID}/${model.id}`,
      ),
    session: async (model: string, extra: object = {}) => {
      const [ref, variant] = model.split("#");
      const [providerID, ...id] = ref!.split("/");
      const { data } = await api("POST", "/api/session", {
        title: "Named",
        location: { directory: project },
        model: { providerID, id: id.join("/"), ...(variant ? { variant } : {}) },
        ...extra,
      });
      const path = `/api/session/${data.id}`;
      const wait = () => api("POST", `/api/experimental/session/${data.id}/wait`);
      return {
        id: data.id as string,
        path,
        wait,
        prompt: async (text: string) => {
          await api("POST", `${path}/prompt`, { text });
          await wait();
        },
        messages: async (): Promise<any[]> =>
          (await api("GET", `${path}/message?order=asc&limit=200`)).data,
      };
    },
  };
}

export type OpenCode = Awaited<ReturnType<typeof startOpenCode>>;
export { ROUTER };
