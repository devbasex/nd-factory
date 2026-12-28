import { describe, expect, it } from "vitest";
import { localEnvStartOrder, parseLocalEnvDefinition } from "../src/local-env-definition.ts";

// 環境定義の検査（#2903。docs/nd-factory/local-environment.md の「受ける定義の形」）

/** 設計書の例 */
const example = () => ({
  version: 1,
  open: "web",
  services: {
    web: {
      image: "node:24",
      command: ["sh", "-c", "npm install && exec npm run dev"],
      port: 3000,
      code: "/app",
      caches: { modules: "/app/node_modules" },
      env: { DATABASE_HOST: "db" },
      memory_mb: 1024,
      needs: ["db"],
    } as Record<string, unknown>,
    db: { image: "postgres:17", port: 5432, env: { POSTGRES_PASSWORD: "example" }, volumes: { data: "/var/lib/postgresql/data" } } as Record<string, unknown>,
  } as Record<string, Record<string, unknown>>,
});
/** 例の web に項目を足すか替えたものの、受けない理由 */
const wrongWith = (web: Record<string, unknown>): string[] => {
  const value = example();
  Object.assign(value.services.web!, web);
  const parsed = parseLocalEnvDefinition(value);
  return parsed.ok ? [] : parsed.violations.map(({ path, rule }) => `${path} ${rule}`);
};

describe("parseLocalEnvDefinition", () => {
  it("設計書の例を受け、省いた項目を埋める", () => {
    const parsed = parseLocalEnvDefinition(example());
    expect(parsed).toMatchObject({ ok: true, definition: { services: { db: { memory_mb: 512, needs: [], caches: {} } } } });
  });

  it.each(["privileged", "devices", "network_mode", "ports", "cap_add", "$schema"])("知らない項目 %s を受けない", (key) => {
    expect(wrongWith({ [key]: true })).toEqual([`services.web.${key} unknown`]);
    expect(parseLocalEnvDefinition({ ...example(), [key]: true })).toEqual({ ok: false, violations: [{ path: key, rule: "unknown" }] });
  });

  it.each(["/var/run/docker.sock:/sock", "./src", "../src", "/proc", "/sys/fs", "/dev", "/run/x", "/var/run/docker.sock", "/app/../proc", "/app/./x", "//proc", "/", "/app/"])("ホストのフォルダになりうるパスと、渡せないパス %s を受けない", (path) => {
    expect(wrongWith({ volumes: { data: path } })).toEqual(["services.web.volumes.data invalid"]);
    expect(wrongWith({ caches: { modules: path } })).toEqual(["services.web.caches.modules invalid"]);
    expect(wrongWith({ code: path })).toEqual(["services.web.code invalid"]);
  });

  it("ボリュームの名前に、ホストのパスを受けない", () => {
    expect(wrongWith({ volumes: { "/home": "/data" } })).toEqual(["services.web.volumes./home invalid"]);
  });

  it("image と dockerfile は、どちらか 1 つだけを受ける。オプションに読める image と、リポジトリの外の dockerfile を受けない", () => {
    expect(wrongWith({ dockerfile: "Dockerfile" })).toEqual(["services.web invalid"]);
    expect(wrongWith({ image: undefined })).toEqual(["services.web invalid"]);
    expect(wrongWith({ image: "--privileged" })).toEqual(["services.web.image invalid"]);
    expect(wrongWith({ image: undefined, dockerfile: "../Dockerfile" })).toContain("services.web.dockerfile invalid");
    expect(wrongWith({ image: undefined, dockerfile: "docker/Dockerfile" })).toEqual([]);
  });

  it.each([63, 4097, 512.5])("メモリ %s MB を受けない", (memory) => {
    expect(wrongWith({ memory_mb: memory })).toEqual(["services.web.memory_mb invalid"]);
  });

  it("open と needs は、port を持つサービスだけを指せる。needs の輪は受けない", () => {
    expect(wrongWith({ port: undefined })).toEqual(["open reference"]);
    expect(wrongWith({ needs: ["cache"] })).toEqual(["services.web.needs.cache reference"]);
    expect(wrongWith({ needs: ["web"] })).toEqual(["services cycle"]);
  });

  it("volumes・caches・code の名前かパスの重なりを受けない", () => {
    expect(wrongWith({ volumes: { modules: "/data" } })).toEqual(["services.web overlap"]);
    expect(wrongWith({ volumes: { data: "/app" } })).toEqual(["services.web overlap"]);
  });

  it("秘密の形の値を受けず、理由に値を載せない。検証環境の中だけを指す URL は受ける", () => {
    // 続けて書くと、漏れの検査が本物の token と見なす
    const token = `ghp_${"a".repeat(36)}`;
    expect(wrongWith({ env: { TOKEN: token } })).toEqual(["services.web.env.TOKEN secret"]);
    expect(wrongWith({ env: { URL: "postgres://app:example@db.example.com/app" } })).toEqual(["services.web.env.URL secret"]);
    expect(wrongWith({ env: { URL: "postgres://app:example@db:5432/app" } })).toEqual([]);
    expect(wrongWith({ env: { URL: `postgres://app:${token}@db:5432/app` } })).toEqual(["services.web.env.URL secret"]);
  });
});

it("localEnvStartOrder は、needs の相手を先に並べる", () => {
  const parsed = parseLocalEnvDefinition(example());
  expect(parsed.ok && localEnvStartOrder(parsed.definition.services)).toEqual(["db", "web"]);
});
