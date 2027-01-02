import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sshForwardCommand, wslForwardCommand } from "@nd-factory/contracts/local-env-routes";
import type { Io } from "../src/io.ts";
import type { LocalEnvStatus } from "../src/local-env/records.ts";
import { ndAppCommand, type NdAppOutcome } from "../src/local-env/nd-app.ts";
import { ok, SES } from "./fixtures/fake-docker.ts";

// セッションの中のコマンド nd-app（docs/nd-factory/local-environment.md の「NDF との分担」）。
// 共有の場所に書いた頼みへ、nd ランタイムの代わりに結果を書き戻す

const DEFINITION = { version: 1, open: "web", services: { web: { image: "node:24", port: 3000 } } };
const env = (over: Partial<LocalEnvStatus> = {}): LocalEnvStatus => ({
  name: "shop",
  state: "running",
  reason: null,
  memory_mb: null,
  storage_mb: null,
  urls: { local: "http://shop.localhost:18081", tailnet: null },
  code_at: null,
  ...over,
});
const status = (over: Partial<LocalEnvStatus> = {}): NdAppOutcome => ({ result: "status", env: env(over) });

let root: string;
let asks: Record<string, unknown>[];
let out: string[];
let err: string[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-app-"));
  await mkdir(join(root, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(root, ".config", "nd-relay", "container-id"), SES);
  await mkdir(join(root, "relay", SES), { recursive: true });
  asks = [];
  out = [];
  err = [];
});
afterEach(async () => await rm(root, { recursive: true, force: true }));

type Given = { readonly file?: string | null; readonly top?: string };
/** answer が null を返せば、結果は届かない */
async function run(args: readonly string[], answer: (op: string) => NdAppOutcome | null, { file = JSON.stringify(DEFINITION), top = "/work/shop" }: Given = {}): Promise<number> {
  const io = { env: {}, home: root, out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
  const dir = join(root, "relay", SES, "local-envs");
  return await ndAppCommand(args, io, {
    relayRoot: join(root, "relay"),
    git: async () => (top === "" ? { ...ok(), code: 128 } : ok(`${top}\n`)),
    read: async (path) => (file !== null && path === `${top}/.ndf/local-env.json` ? file : await Promise.reject(new Error("ENOENT"))),
    sleep: async () => {
      for (const name of (await readdir(dir)).filter((entry) => entry.endsWith(".request"))) {
        const ask = JSON.parse(await readFile(join(dir, name), "utf8")) as { op: string };
        if (!asks.some((seen) => JSON.stringify(seen) === JSON.stringify(ask))) asks.push(ask);
        const result = answer(ask.op);
        if (result !== null) await writeFile(join(dir, name.replace(".request", ".result")), JSON.stringify(result));
      }
    },
  });
}

describe("nd-app", () => {
  it("up は、リポジトリの環境定義と根を渡し、立ち上がった状態と URL を出す", async () => {
    expect(await run(["up"], (op) => (op === "status" ? status({ state: "stopped" }) : status()))).toBe(0);
    expect(asks).toMatchObject([{ op: "status" }, { op: "up", definition: DEFINITION, path: "/work/shop" }]);
    expect(out.join("\n")).toContain("http://shop.localhost:18081");
  });

  it.each(["stop", "remove"])("%s を頼み、結果を出す", async (op) => {
    expect(await run([op], (asked) => (asked === "remove" ? { result: "removed" } : status({ state: "stopped", reason: "user" })))).toBe(0);
    expect(asks.map((ask) => ask["op"])).toEqual(["status", op]);
    expect(out).toHaveLength(1);
  });

  it("status --json は状態をそのまま、open は動いているときだけ URL を出す", async () => {
    expect(await run(["status", "--json"], () => status())).toBe(0);
    expect(JSON.parse(out.pop()!)).toEqual(env());
    expect(await run(["open"], () => status())).toBe(0);
    expect(out).toEqual(["http://shop.localhost:18081"]);
    expect(await run(["open"], () => status({ state: "stopped" }))).toBe(1);
    expect(out).toHaveLength(1);
  });

  it("open は、ほかの端末で試す道をフロントと同じ元の順に出し、宛先を埋めずに本人へ渡す", async () => {
    expect(await run(["open"], () => status())).toBe(0);
    const lines = err.join("\n").split("\n");
    const phone = lines.findIndex((line) => line.startsWith("スマートフォンから"));
    const routes = (part: readonly string[]): string[] => part.filter((line) => /^ {2}\d\. /.test(line));
    const order = (found: readonly string[], words: readonly RegExp[]): void => {
      expect(found).toHaveLength(words.length);
      words.forEach((word, index) => expect(found[index]).toMatch(word));
    };
    order(routes(lines.slice(0, phone)), [/1\. SSH のポートフォワード/, /2\. すでに入っている Tailscale/, /3\. 所有PC の SSH を有効に/, /4\. Tailscale を両方の端末に入れ/]);
    order(routes(lines.slice(phone)), [/1\. すでに入っている Tailscale/, /2\. .*SSH のアプリ/, /3\. Tailscale を両方の端末に入れ/]);
    expect(lines.map((line) => line.trim())).toEqual(expect.arrayContaining([sshForwardCommand({ port: 18081 }), wslForwardCommand({ port: 18081 })]));
  });

  it("open は、Tailscale の URL があればそれを出す", async () => {
    const tailnet = "https://acme-pc.tail1234.ts.net:18081";
    expect(await run(["open"], () => status({ urls: { local: "http://shop.localhost:18081", tailnet } }))).toBe(0);
    expect(err.join("\n")).toContain(tailnet);
    expect(out).toEqual(["http://shop.localhost:18081"]);
  });

  it("open は、機能を使えないときと止まっているときに、URL も道も出さない", async () => {
    expect(await run(["open"], () => ({ result: "refused", code: "feature_off", details: [] }))).toBe(1);
    expect(await run(["open"], () => status({ state: "stopped" }))).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("\n")).not.toMatch(/SSH|Tailscale/);
  });

  it("断られたら理由の詳しいことを出して 1 で終わり、機能を使えないときは長い頼みを書かない", async () => {
    expect(await run(["up"], (op) => (op === "up" ? { result: "refused", code: "too_many", details: ["blog", "wiki"] } : status()))).toBe(1);
    expect(err.join("\n")).toMatch(/blog\nwiki/);
    asks = [];
    expect(await run(["up"], () => ({ result: "refused", code: "feature_off", details: [] }))).toBe(1);
    expect(asks.map((ask) => ask["op"])).toEqual(["status"]);
  });

  it("待っても通らない上限で断られたら、今の値・上限・減らし方を出す", async () => {
    const capacity = { now: 4608, limit: 2048, unit: "MB", reduce: "shrink" } as const;
    expect(await run(["up"], (op) => (op === "up" ? { result: "refused", code: "memory_limit", details: [], capacity } : status()))).toBe(1);
    expect(err.join("\n")).toMatch(/今の値: 4608 MB、上限: 2048 MB\n減らし方: .*memory_mb/);
  });

  it("上限が空くのを待つ間は、待てばよいことを 1 回だけ出して待ち続け、立ち上がったら 0 で終わる", async () => {
    let checks = 0;
    const waiting = { code: "too_many", resumes: true } as const;
    const answer = (op: string): NdAppOutcome | null => {
      if (op === "up") return checks < 4 ? null : status();
      checks += 1;
      return { ...status({ state: "preparing", ...(checks > 1 ? { waiting } : {}) }), ...(checks > 1 ? { running: ["blog", "wiki"] } : {}) } as NdAppOutcome;
    };
    expect(await run(["up"], answer)).toBe(0);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/blog・wiki.*頼み直さずに待って/);
    expect(asks.filter(({ op }) => op === "up")).toHaveLength(1);
  });

  it("結果が届かなければ 1 で終わり、頼みを残さない", async () => {
    expect(await run(["stop"], () => null)).toBe(1);
    expect(asks.map((ask) => ask["op"])).toEqual(["status"]);
    expect(await readdir(join(root, "relay", SES, "local-envs"))).toEqual([]);
  });

  it.each<[string, Given]>([
    ["リポジトリの外", { top: "" }],
    ["/work の外", { top: "/home/node/shop" }],
    ["環境定義が無い", { file: null }],
    ["JSON でない", { file: "{" }],
    ["大きすぎる", { file: JSON.stringify("x".repeat(200_001)) }],
  ])("up は、%sなら頼まずに 1 で終わる", async (_name, given) => {
    expect(await run(["up"], () => status(), given)).toBe(1);
    expect(asks).toEqual([]);
    expect(err).toHaveLength(1);
  });

  it.each([[[]], [["start"]], [["up", "web"]], [["up", "--json"]], [["status", "--all"]]])("引数の誤り %j は 2 で終わる", async (args) => {
    expect(await run(args, () => status())).toBe(2);
    expect(asks).toEqual([]);
  });

  it("セッションのコンテナの外では 1 で終わる", async () => {
    await rm(join(root, ".config"), { recursive: true });
    expect(await run(["status"], () => status())).toBe(1);
  });
});
