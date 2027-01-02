import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseLocalEnvDefinition } from "@nd-factory/contracts/local-env-definition";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCommandRunner, createPipeRunner } from "../src/command.ts";
import { localEnvBytes } from "../src/local-env/breakdown.ts";
import type { CodeSource } from "../src/local-env/code.ts";
import { copyCode } from "../src/local-env/code.ts";
import { gateContainer, LOCAL_ENV_LABEL, removeContainers, serviceContainer } from "../src/local-env/containers.ts";
import { createLocalEnvs } from "../src/local-env/envs.ts";
import { hasCrashed, lastRequestAt, machineRestarted, readContainers, readMemory } from "../src/local-env/lifetime.ts";
import { createOpenedWatch } from "../src/local-env/opened.ts";
import { replaceGate, startLocalEnv, type LocalEnvStarted } from "../src/local-env/start.ts";
import { fakeTailscale } from "./fixtures/fake-tailscale.ts";

// ローカル検証環境の部品を、本物の Docker と Caddy で通す（#2903）。検証環境を 1 つ立て、受付の守りを外から確かめる

const run = createCommandRunner("docker");
const deps = { docker: run, pipe: createPipeRunner("docker"), now: Date.now, sleep: async (ms: number) => await sleep(ms), space: { stage: () => null, measure: async () => null }, onImageAdded: async () => undefined };
const ENV = `it-${randomBytes(4).toString("hex")}`;
const WORK = `nd-local-env-it-${ENV}`;
/** git と GNU の道具の入ったイメージ。セッションのイメージの代わり */
const TOOLS = "node:24";
const source: CodeSource = { volume: WORK, mount: "/work", path: "/work/shop", image: TOOLS };

/** 受けた要求の Cookie と URL を返すアプリ。別のポートでも待ち、WebSocket の切り替えに応える。書けることは、起きたときに確かめる */
const SERVER = `
const { createServer } = require("node:http");
require("node:fs").writeFileSync("/app/made-by-app", "x");
require("node:fs").appendFileSync("/app/cache/starts", "x");
const server = createServer((q, s) => s.end(JSON.stringify({ app: true, url: q.url, cookie: q.headers.cookie ?? null })));
server.on("upgrade", (q, s) => s.end("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n"));
server.listen(3000);
createServer((q, s) => s.end("other-port")).listen(3001);
`;
const definition = (db: Record<string, unknown> = { volumes: { data: "/var/lib/postgresql/data" } }) => ({
  version: 1,
  open: "web",
  services: {
    web: { dockerfile: "docker/Dockerfile", command: ["node", "server.js"], port: 3000, code: "/app", caches: { cache: "/app/cache" }, memory_mb: 256, needs: ["db"] },
    db: { image: "postgres:17", port: 5432, env: { POSTGRES_PASSWORD: "example" }, ...db },
  },
});
const parsed = () => {
  const found = parseLocalEnvDefinition(definition());
  if (!found.ok) throw new Error(JSON.stringify(found.violations));
  return found.definition;
};

const must = async (args: readonly string[], input = ""): Promise<string> => {
  const result = await run(args, { input, timeoutMs: 10 * 60_000 });
  if (result.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} が失敗した: ${result.stderr}`);
  return result.stdout;
};
/** セッションの代わりに、作業場所で打つ */
const inWork = async (script: string): Promise<string> => await must(["run", "--rm", "--interactive", "--user", "1000:1000", "--volume", `${WORK}:/work`, "--workdir", "/work/shop", TOOLS, "bash", "-euc", script], SERVER);
const start = async (): Promise<LocalEnvStarted> => {
  const started = await startLocalEnv(deps, { env: ENV, definition: definition(), source });
  if (!started.ok) throw new Error(`${started.code}: ${started.details.join("\n")}`);
  return started;
};

type Answer = { status: number; headers: NodeJS.Dict<string | string[]>; body: string };
/** 受付へ、名前・オリジン・Cookie を決めて打つ */
const ask = async (port: number, path: string, headers: Record<string, string>): Promise<Answer> =>
  await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers, agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += String(chunk)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: "" });
    });
    req.on("error", reject);
    req.end();
  });

describe("本物の Docker に立てたローカル検証環境", () => {
  let started: LocalEnvStarted;
  let port: number;
  let host: string;
  let cookie: string;

  beforeAll(async () => {
    await must(["volume", "create", WORK]);
    await must(["run", "--rm", "--volume", `${WORK}:/work`, TOOLS, "sh", "-c", "mkdir /work/shop && chown 1000:1000 /work/shop"]);
    await inWork(`
      git init -q; mkdir -p docker src/deep
      cat > server.js
      printf 'FROM node:24-slim\\nCOPY src /burnt\\nUSER node\\n' > docker/Dockerfile
      echo .env > .gitignore; echo TOKEN=x > .env; echo a > src/deep/tracked; echo b > src/removed; chmod 600 src/deep/tracked
      git add -A; echo c > 'src/new file'`);
    started = await start();
    ({ host } = new URL(started.url));
    port = Number(new URL(started.url).port);
    cookie = `nd_gate_${ENV}=${started.gateKey}`;
  }, 15 * 60_000);
  afterAll(async () => {
    await removeContainers(run, ENV);
    await run(["network", "rm", `nd-env_${ENV}`]);
    const volumes = (await must(["volume", "ls", "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}=${ENV}`])).split("\n").filter((name) => name !== "");
    await run(["volume", "rm", WORK, ...volumes]);
    await run(["rmi", `nd-local-env/${ENV}:web`]);
  }, 120_000);

  it("合言葉の無い要求と、違う合言葉を断る", async () => {
    expect((await ask(port, "/", { host })).status).toBe(403);
    expect((await ask(port, "/", { host, cookie: `nd_gate_${ENV}=${"x".repeat(43)}` })).status).toBe(403);
    expect((await ask(port, `/__nd/open?key=${"x".repeat(43)}`, { host, cookie })).status).toBe(403);
  });

  it("合言葉を Cookie に替えて / へ移し、アプリには受付の Cookie を渡さない", async () => {
    const opened = await ask(port, `/__nd/open?key=${started.gateKey}`, { host });
    expect(opened).toMatchObject({ status: 303, headers: { location: "/" } });
    expect(String(opened.headers["set-cookie"])).toBe(`${cookie}; Path=/; HttpOnly; SameSite=Lax`);
    const received = async (value: string) => JSON.parse((await ask(port, "/a?b=c", { host, cookie: value })).body) as unknown;
    expect(await received(`a=1; ${cookie}; nd_gate_blog=other; my_nd_gate_x=2`)).toEqual({ app: true, url: "/a?b=c", cookie: "a=1; my_nd_gate_x=2" });
    expect(await received(`nd_gate_blog=other; ${cookie}; a=1`)).toMatchObject({ cookie: "a=1" });
  });

  it("別の名前を断る", async () => {
    for (const other of ["127.0.0.1", "localhost", "blog.localhost", `${ENV}.localhost.example.com`]) {
      expect((await ask(port, "/", { host: `${other}:${port}`, cookie })).status).toBe(421);
    }
  });

  it("ほかのオリジンの要求と WebSocket を断り、自分のオリジンは通す", async () => {
    const upgrade = { connection: "Upgrade", upgrade: "websocket" };
    for (const origin of ["http://example.com", "null", `http://${ENV}.localhost:${port + 1}`, `https://${host}`]) {
      expect((await ask(port, "/", { host, cookie, origin })).status).toBe(403);
      expect((await ask(port, "/", { host, cookie, origin, ...upgrade })).status).toBe(403);
    }
    expect((await ask(port, "/", { host, cookie, origin: started.url })).status).toBe(200);
    expect((await ask(port, "/", { host, cookie, origin: started.url, ...upgrade })).status).toBe(101);
  });

  it("手元の番号を替えた URL でも通し、ほかのサイトのオリジンと違う名前は断る", async () => {
    const upgrade = { connection: "Upgrade", upgrade: "websocket" };
    const moved = `${ENV}.localhost:${port === 28_081 ? 38_081 : 28_081}`;
    expect((await ask(port, `/__nd/open?key=${started.gateKey}`, { host: moved })).status).toBe(303);
    expect((await ask(port, "/", { host: moved, cookie, origin: `http://${moved}` })).status).toBe(200);
    expect((await ask(port, "/", { host: moved, cookie, origin: `http://${moved}`, ...upgrade })).status).toBe(101);
    expect((await ask(port, "/", { host: moved, origin: `http://${moved}` })).status).toBe(403);
    for (const origin of ["http://example.com", "null", started.url, `https://${moved}`]) expect((await ask(port, "/", { host: moved, cookie, origin })).status).toBe(403);
    // Host に埋めた印を、どのポートとも合う形に読まない
    expect((await ask(port, "/", { host: `${ENV}.localhost:*`, cookie, origin: `http://${moved}` })).status).not.toBe(200);
    expect((await ask(port, "/", { host: "example.com:28081", cookie, origin: "http://example.com:28081" })).status).toBe(421);
  });

  it("serve を張っている間だけ、この PC の ts.net の名前と https のオリジンを受け、合言葉の無い要求は断る", async () => {
    const tailnetHost = "pc.tail1234.ts.net";
    const tailnet = `${tailnetHost}:${port}`;
    const upgrade = { connection: "Upgrade", upgrade: "websocket" };
    const status = async (headers: Record<string, string>, path = "/") => (await ask(port, path, headers)).status;
    expect(await status({ host: tailnet, cookie })).toBe(421);
    await replaceGate(deps, { env: ENV, definition: definition(), key: started.gateKey, tailnetHost });
    try {
      expect(await status({ host: tailnet })).toBe(403);
      expect(await status({ host: tailnet }, `/__nd/open?key=${started.gateKey}`)).toBe(303);
      expect(await status({ host: tailnet, cookie })).toBe(200);
      expect(await status({ host: tailnet, cookie, origin: `https://${tailnet}` })).toBe(200);
      expect(await status({ host: tailnet, cookie, origin: `https://${tailnet}`, ...upgrade })).toBe(101);
      for (const origin of [`http://${tailnet}`, started.url, "https://other.tail1234.ts.net", "https://example.com", "null"]) expect(await status({ host: tailnet, cookie, origin })).toBe(403);
      for (const other of ["other.tail1234.ts.net", "pc.tail9999.ts.net", `${tailnetHost}.example.com`]) expect(await status({ host: `${other}:${port}`, cookie })).toBe(421);
      // 同じ PC から開く道は、今までどおり
      expect(await status({ host, cookie, origin: started.url })).toBe(200);
      for (const origin of [`https://${host}`, `https://${tailnet}`]) expect(await status({ host, cookie, origin })).toBe(403);
    } finally {
      await replaceGate(deps, { env: ENV, definition: definition(), key: started.gateKey, tailnetHost: null });
    }
    expect(await status({ host: tailnet, cookie })).toBe(421);
  }, 120_000);

  it("開く URL の番号だけを記録に残して読み、合言葉・Cookie・ほかの URL は残さない", async () => {
    const watch = createOpenedWatch(run, undefined);
    const arrived = new Promise<void>((resolve) => void watch.follow(ENV, (number) => number === "31415926" && resolve()));
    const open = async (query: string, key = started.gateKey) => (await ask(port, `/__nd/open?key=${key}${query}`, { host, cookie })).status;
    expect(await open("&number=27182818")).toBe(303);
    // 違う合言葉の番号と、番号の形でない値は残さない。開くことは妨げない
    expect(await open("&number=99999999", "x".repeat(43))).toBe(403);
    for (const value of [started.gateKey, "private-value", "1234567", "12345678&number=87654321", ""]) expect(await open(`&number=${value}`)).toBe(303);
    await ask(port, "/private-path?number=88888888", { host, cookie });
    expect(await open("&number=31415926")).toBe(303);
    await arrived;
    watch.close();
    const logs = await run(["logs", gateContainer(ENV)]);
    expect([...logs.stdout.matchAll(/"opened_number":"([^"]*)"/g)].map(([, number]) => number)).toEqual(["27182818", "31415926"]);
    expect(`${logs.stdout}${logs.stderr}`).not.toMatch(new RegExp(`${started.gateKey}|private-|nd_gate_|99999999|88888888|87654321`));
  });

  it("アプリのほかのポートとほかのサービスには、どの書き方でも届かない。PC にポートを出すのは受付だけ", async () => {
    for (const path of ["http://web:3001/", "//web:3001/", "/:3001/", "/@web:3001/"]) expect((await ask(port, path, { host, cookie })).body).not.toContain("other-port");
    expect((await ask(port, "/", { host: `${ENV}.localhost:3001`, cookie })).body).toContain('"app":true');
    for (const service of ["web", "db"]) expect((await must(["port", serviceContainer(ENV, service)])).trim()).toBe("");
    expect((await must(["port", gateContainer(ENV)])).trim().split("\n").every((line) => /-> (?:127\.0\.0\.1|\[::1\]):\d+$/.test(line))).toBe(true);
  });

  it("合言葉も URL も、受付の記録に残さない", async () => {
    // アプリを止めた後の失敗（502）も、URL を残さない
    await must(["stop", serviceContainer(ENV, "web")]);
    expect((await ask(port, "/private-path", { host, cookie })).status).toBe(502);
    const logs = await run(["logs", gateContainer(ENV)]);
    expect(`${logs.stdout}${logs.stderr}`).not.toMatch(new RegExp(`${started.gateKey}|private-path`));
    await must(["start", serviceContainer(ENV, "web")]);
  });

  it("受付に届いた最後の要求の時刻に、WebSocket と、断った要求を数えない", async () => {
    await ask(port, "/", { host, cookie });
    const before = await lastRequestAt(run, ENV);
    expect(Math.abs(Date.now() - before!)).toBeLessThan(60_000);
    expect((await ask(port, "/", { host, cookie, connection: "Upgrade", upgrade: "websocket" })).status).toBe(101);
    expect((await ask(port, "/", { host })).status).toBe(403);
    expect((await ask(port, `/__nd/open?key=${"x".repeat(43)}`, { host })).status).toBe(403);
    expect((await ask(port, "/", { host: "example.com", cookie })).status).toBe(421);
    expect(await lastRequestAt(run, ENV)).toBe(before);
    await ask(port, "/", { host, cookie });
    expect(await lastRequestAt(run, ENV)).toBeGreaterThan(before!);
  });

  it("コンテナの様子とメモリを読み、Docker の側から起こし直された受付を見分ける", async () => {
    const { services } = parsed();
    const before = await readContainers(run, ENV);
    const startedAt = before.get(gateContainer(ENV))!.startedAt;
    expect([...before.keys()].sort()).toEqual([gateContainer(ENV), serviceContainer(ENV, "db"), serviceContainer(ENV, "web")]);
    expect(machineRestarted(before.get(gateContainer(ENV)), startedAt)).toBe(false);
    expect(hasCrashed(ENV, services, before)).toBe(false);
    const memory = await readMemory(run, ENV, services, before);
    // cgroup の使えない Docker では量が 0 になり、測れない
    if (memory !== null) expect(memory.total).toBeGreaterThanOrEqual(memory.db);
    await must(["restart", gateContainer(ENV)]);
    expect(machineRestarted((await readContainers(run, ENV)).get(gateContainer(ENV)), startedAt)).toBe(true);
  });

  const inApp = async (script: string): Promise<string> => (await must(["exec", serviceContainer(ENV, "web"), "sh", "-c", script])).trim();

  it("無視の対象のファイルを写さず、組み立ての文脈にも入れない。写したものはアプリの利用者が書ける", async () => {
    expect(await inApp("cd /app && find . -path ./cache -prune -o -type f -print | sort")).toBe(
      ["./.gitignore", "./.nd-code-files", "./docker/Dockerfile", "./made-by-app", "./server.js", "./src/deep/tracked", "./src/new file", "./src/removed"].join("\n"),
    );
    expect(await inApp("find / -name .env -not -path '/proc/*' 2>/dev/null; echo x >> /app/src/deep/tracked; stat -c %U /app /app/src/deep /app/cache")).toBe("node\nnode\nnode");
    expect(await inApp("ls /burnt")).toContain("deep");
  });

  it("起こし直すと、ポートとデータは残り、合言葉は替わり、消えたファイルは写し先からも消える", async () => {
    const psql = (sql: string) => must(["exec", serviceContainer(ENV, "db"), "psql", "-U", "postgres", "-Atc", sql]);
    await psql("create table kept (id int); insert into kept values (7)");
    // アプリが、消えるフォルダの場所を外へのリンクに替えていても、写す手順はリンクを辿らない
    await inWork("rm src/removed; echo changed > src/deep/tracked");
    await inApp("rm -r /app/src/deep && ln -s /tmp /app/src/deep");
    const again = await start();
    expect(again.url).toBe(started.url);
    expect((await ask(port, "/", { host, cookie })).status).toBe(403);
    expect((await ask(port, "/", { host, cookie: `nd_gate_${ENV}=${again.gateKey}` })).status).toBe(200);
    expect((await psql("select id from kept")).trim()).toBe("7");
    // 前の DB が片付けをせずに終わると、PostgreSQL は起きたときに復旧の記録を出す
    expect((await run(["logs", serviceContainer(ENV, "db")])).stderr).toMatch(/database system was shut down at/);
    expect(await inApp("ls /app/src; cat /app/src/deep/tracked; ls /app/made-by-app; cat /app/cache/starts | wc -c")).toMatch(/^deep\nnew file\nchanged\n\/app\/made-by-app\n[23]$/);
  }, 300_000);

  it("宣言の無い VOLUME があれば、今動いているものに触れずに理由を返す", async () => {
    const before = await must(["ps", "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}=${ENV}`]);
    expect(await startLocalEnv(deps, { env: ENV, definition: definition({}), source })).toMatchObject({ ok: false, replaced: false, code: "undeclared_volume", details: ["services.db: /var/lib/postgresql/data"] });
    expect(await must(["ps", "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}=${ENV}`])).toBe(before);
  });

  it("上限を超えるコードは写さない", async () => {
    await expect(copyCode(run, source, `nd-env_${ENV}_web_code`, "1000:1000", 1024)).rejects.toMatchObject({ code: "code_too_large" });
  });

  it("起きないアプリは、出力の末尾を添えて断り、コンテナを残さない", async () => {
    const broken = { version: 1, open: "web", services: { web: { image: "node:24-slim", command: ["sh", "-c", "echo broken-app; exit 3"], port: 3000 } } };
    const result = await startLocalEnv(deps, { env: ENV, definition: broken, source });
    expect(result).toMatchObject({ ok: false, code: "start_failed", details: ["services.web: exited 3", expect.stringContaining("broken-app")] });
    expect(await must(["ps", "--all", "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}=${ENV}`])).toBe("");
  });

  it("# syntax= を書いた Dockerfile は、組み立てずに断る", async () => {
    await inWork("printf '# syntax=example.com/other\\nFROM node:24-slim\\n' > docker/Dockerfile");
    expect(await startLocalEnv(deps, { env: ENV, definition: definition(), source })).toMatchObject({ ok: false, code: "dockerfile", details: ["docker/Dockerfile:1: syntax"] });
  });

  it("使っている量を測り、止まった検証環境の caches とビルドキャッシュを消し、データとコードの写しと、元からあったイメージを残す", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-local-env-it-"));
    const volumes = async (): Promise<string> => await must(["volume", "ls", "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}=${ENV}`]);
    const ownCache = async (): Promise<readonly string[]> => Object.keys((JSON.parse(await readFile(join(dir, "local-env-storage.json"), "utf8")) as { build_cache: object }).build_cache);
    try {
      // 前のテストが、断られる Dockerfile に替えている
      await inWork("printf 'FROM node:24-slim\\nRUN echo storage > /storage\\nUSER node\\n' > docker/Dockerfile");
      const envs = await createLocalEnvs({ ...deps, dir, tailscale: fakeTailscale().run });
      const app = { project_id: "prj_0190a0b0-0000-7000-8000-000000000001", definition: definition(), source };
      expect(await envs.start(ENV, app)).toMatchObject({ ok: true });
      // 覚え書きの無い検証環境（前のテストの実行）のビルドキャッシュも、ここで消える
      expect((await envs.clean(false)).failed).toBe(0);
      expect((await envs.status(ENV)).storage_mb).toMatchObject({ data: expect.any(Number) as number, rebuildable: expect.any(Number) as number });
      expect((await envs.status(ENV)).storage_mb!.data).toBeGreaterThan(20);
      expect((await ownCache()).length).toBeGreaterThan(0);
      const { items: counted, unreadable } = await localEnvBytes(run, await must(["system", "df", "--verbose", "--format", "{{json .}}"]), dir);
      expect(unreadable).toEqual([]);
      const sumOf = (part: string): number => counted.filter(([name]) => name === `local_env:${ENV}:${part}`).reduce((sum, [, bytes]) => sum + bytes, 0);
      expect(sumOf("data")).toBeGreaterThan(20_000_000);
      expect(sumOf("rebuildable")).toBeGreaterThan(0);
      await envs.stop(ENV, "storage");
      expect((await envs.clean(true)).failed).toBe(0);
      expect(await ownCache()).toEqual([]);
      expect((await volumes()).trim().split("\n").sort()).toEqual([`nd-env_${ENV}_db_data_data`, `nd-env_${ENV}_web_code`]);
      await must(["image", "inspect", "node:24-slim", "postgres:17", "caddy:2"]);
      expect(await envs.start(ENV, null)).toMatchObject({ ok: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 300_000);

  it("消すと、コンテナ・データ・ネットワーク・組み立てたイメージが残らない", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-local-env-it-"));
    try {
      const envs = await createLocalEnvs({ ...deps, dir, tailscale: fakeTailscale().run });
      const app = { version: 1, open: "web", services: { web: { image: "node:24-slim", command: ["node", "-e", "require('http').createServer((q, s) => s.end()).listen(3000)"], port: 3000 } } };
      expect((await envs.start(ENV, { project_id: "prj_0190a0b0-0000-7000-8000-000000000001", definition: app, source })).ok).toBe(true);
      expect(await envs.status(ENV)).toMatchObject({ state: "running", urls: { local: started.url } });
      await envs.remove(ENV);
      const label = `label=${LOCAL_ENV_LABEL}=${ENV}`;
      for (const list of [["ps", "--all"], ["volume", "ls"], ["network", "ls"], ["image", "ls"]]) expect(await must([...list, "--quiet", "--filter", label])).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
