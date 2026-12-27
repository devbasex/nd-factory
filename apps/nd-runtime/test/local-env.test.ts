import { createServer, type Server } from "node:net";
import { type LocalEnvService, parseLocalEnvDefinition } from "@nd-factory/contracts/local-env-definition";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { serviceRunArgs } from "../src/local-env/containers.ts";
import { gateConfig, gateRunArgs } from "../src/local-env/gate.ts";
import { undeclaredVolumes } from "../src/local-env/images.ts";
import { ensureGatePort, freeHosts } from "../src/local-env/port.ts";

// ローカル検証環境の部品（#2903。docs/nd-factory/local-environment.md）。本物の Docker での動きは local-env.integration.test.ts が確かめる

const service = (fields: Record<string, unknown>): LocalEnvService => {
  const parsed = parseLocalEnvDefinition({ version: 1, open: "web", services: { web: { port: 3000, ...fields } } });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.violations));
  return parsed.definition.services.web!;
};
const valuesOf = (args: readonly string[], flag: string): string[] => args.flatMap((arg, index) => (arg === flag ? [args[index + 1] ?? ""] : []));

describe("サービスの docker の引数", () => {
  it("ポートを出さず、権限をすべて落とし、公式の DB のイメージにだけ決めた権限を戻す", () => {
    const capsOf = (image: string) => valuesOf(serviceRunArgs("shop", "web", service({ image }), image), "--cap-add");
    const args = serviceRunArgs("shop", "web", service({ image: "node:24" }), "node:24");
    expect(args).not.toContain("--publish");
    expect(valuesOf(args, "--cap-drop")).toEqual(["ALL"]);
    expect(valuesOf(args, "--memory-swap")).toEqual(valuesOf(args, "--memory"));
    const restored = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID"];
    for (const image of ["postgres:17", "docker.io/library/postgres", "public.ecr.aws/docker/library/mysql:8.4"]) expect(capsOf(image)).toEqual(restored);
    for (const image of ["node:24", "acme/postgres:17", "registry.example.com:5000/postgres"]) expect(capsOf(image)).toEqual([]);
  });

  it("パスの中の「,」を、マウントの項目として渡さない", () => {
    const path = "/data,type=bind,src=/home";
    const args = serviceRunArgs("shop", "web", service({ image: "node:24", volumes: { data: path } }), "node:24");
    expect(args).not.toContain("--mount");
    expect(valuesOf(args, "--volume")).toEqual([`nd-env_shop_web_data_data:${path}`]);
  });

  it("コマンドはイメージの後ろに、語のまま並べる", () => {
    expect(serviceRunArgs("shop", "web", service({ image: "node:24", command: ["--privileged", "a b"] }), "node:24").slice(-3)).toEqual(["node:24", "--privileged", "a b"]);
  });
});

describe("undeclaredVolumes", () => {
  const facts = { volumes: ["/var/lib/data/", "/cache"], user: "" };
  it("イメージの VOLUME のうち、volumes・caches のどちらにも無いパスを返す", () => {
    expect(undeclaredVolumes(facts, service({ image: "db" }))).toEqual(["/var/lib/data/", "/cache"]);
    expect(undeclaredVolumes(facts, service({ image: "db", volumes: { data: "/var/lib/data" } }))).toEqual(["/cache"]);
    expect(undeclaredVolumes(facts, service({ image: "db", volumes: { data: "/var/lib/data" }, caches: { cache: "/cache" } }))).toEqual([]);
  });
});

describe("受付", () => {
  const gate = { env: "shop", port: 18_081, key: "k".repeat(43), target: { service: "web", port: 3000 } };
  it("ポートを、PC の中のアドレスだけに出す", () => {
    expect(valuesOf(gateRunArgs(gate, ["127.0.0.1", "::1"]), "--publish")).toEqual(["127.0.0.1:18081:8080", "[::1]:18081:8080"]);
  });
  it("設定に埋める名前と合言葉の形が違えば、作らない", () => {
    expect(() => gateConfig({ ...gate, env: "shop\n respond 200" })).toThrow();
    expect(() => gateConfig({ ...gate, key: `${"k".repeat(43)}\n` })).toThrow();
  });
});

/** ネットワークのラベルだけを覚える、`docker network` の代わり */
function networks(): CommandRunner {
  const ports = new Map<string, string>();
  const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
  return async (args) => {
    if (args[1] === "ls") return ok([...ports].map(([name, port]) => `${name} ${port}\n`).join(""));
    ports.set(args.at(-1)!, valuesOf(args, "--label").at(-1)!.split("=")[1]!);
    return ok("");
  };
}
const BOTH = ["127.0.0.1", "::1"];

describe("受付のポート", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(async (server) => await new Promise((resolve) => server.close(resolve))));
  });
  const occupy = async (host: string): Promise<number> => {
    const server = createServer();
    servers.push(server);
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, host, resolve));
    return (server.address() as { port: number }).port;
  };

  it.each(BOTH)("%s だけをほかのプログラムが使っている番号は、空いていない", async (host) => {
    expect(await freeHosts(await occupy(host))).toBeNull();
  });

  it("空いていない番号と、ほかの検証環境の番号を飛ばして選び、起こし直しても替えない", async () => {
    const docker = networks();
    let taken = new Set([18_081]);
    const free = async (port: number) => (taken.has(port) ? null : BOTH);
    expect(await ensureGatePort(docker, "shop", free)).toEqual({ port: 18_082, hosts: BOTH });
    taken = new Set();
    // 18081 が空いた後も、選んだ番号のまま
    expect((await ensureGatePort(docker, "shop", free)).port).toBe(18_082);
    taken = new Set([18_081]);
    expect((await ensureGatePort(docker, "blog", free)).port).toBe(18_083);
    taken = new Set([18_082]);
    await expect(ensureGatePort(docker, "shop", free)).rejects.toMatchObject({ code: "port_taken" });
  });
});
