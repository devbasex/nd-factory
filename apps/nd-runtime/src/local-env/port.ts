import { createServer } from "node:net";
import type { CommandRunner } from "../command.ts";
import { SHORT_MS } from "../session-containers.ts";
import { checked, envLabel, linesOf, LOCAL_ENV_LABEL, LocalEnvFailure, localEnvNetwork } from "./containers.ts";

// 受付のポート選び（docs/nd-factory/local-environment.md の「守り」）。選んだ番号は、検証環境のネットワークのラベルに残し、起こし直しても替えない

const PORT_LABEL = `${LOCAL_ENV_LABEL}.port`;
/** 選ぶ範囲。OS が外への接続に使う番号（Linux は 32768 から）より下に置く */
const PORT_FIRST = 18_081;
const PORT_LAST = 18_999;
const LOOPBACK = ["127.0.0.1", "::1"] as const;
/** この PC に `::1` が無いときの、待ち受けの失敗。無いところでは、ほかのプログラムも待てない */
const ABSENT = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT"]);

const tryListen = (host: string, port: number): Promise<"free" | "taken" | "absent"> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(host === "::1" && ABSENT.has(error.code ?? "") ? "absent" : "taken"));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve("free")));
  });

/** `port` を待てる PC の中のアドレス。どちらかを、ほかのプログラムが使っていれば null */
export async function freeHosts(port: number): Promise<readonly string[] | null> {
  const found = await Promise.all(LOOPBACK.map(async (host) => ({ host, state: await tryListen(host, port) })));
  return found.some(({ state }) => state === "taken") ? null : found.filter(({ state }) => state === "free").map(({ host }) => host);
}

/** 検証環境のネットワークの名前と、選んである番号 */
export async function gatePorts(docker: CommandRunner): Promise<ReadonlyMap<string, number>> {
  const listed = checked(await docker(["network", "ls", "--filter", `label=${PORT_LABEL}`, "--format", `{{.Name}} {{.Label "${PORT_LABEL}"}}`], { timeoutMs: SHORT_MS }), "docker_failed");
  return new Map(linesOf(listed).map((line) => [line.split(" ")[0]!, Number(line.split(" ")[1])]));
}

export type GatePort = { readonly port: number; readonly hosts: readonly string[] };

/**
 * 検証環境のネットワークと、受付のポート。ネットワークがあれば前と同じ番号を使い、ほかのプログラムが使っていれば、替えずに port_taken で断る。
 * 無ければ、ほかの検証環境（停止中も）の番号を避けて選ぶ。受付を止めてから呼ぶ
 */
export async function ensureGatePort(docker: CommandRunner, env: string, free: typeof freeHosts = freeHosts): Promise<GatePort> {
  const ports = await gatePorts(docker);
  const network = localEnvNetwork(env);
  const kept = ports.get(network);
  if (kept !== undefined) {
    const hosts = await free(kept);
    if (hosts === null) throw new LocalEnvFailure("port_taken", [String(kept)]);
    return { port: kept, hosts };
  }
  const used = new Set(ports.values());
  for (let port = PORT_FIRST; port <= PORT_LAST; port += 1) {
    const hosts = used.has(port) ? null : await free(port);
    if (hosts === null) continue;
    checked(await docker(["network", "create", ...envLabel(env), "--label", `${PORT_LABEL}=${port}`, network], { timeoutMs: SHORT_MS }), "start_failed");
    return { port, hosts };
  }
  throw new LocalEnvFailure("port_taken", [`${PORT_FIRST}-${PORT_LAST}`]);
}
