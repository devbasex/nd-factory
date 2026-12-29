import { mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createClock } from "@nd-factory/core/clock";
import { verifyDpopRequest, type DpopSubject, type DpopVerdict } from "@nd-factory/core/dpop";
import { calculateJwkThumbprint, type JWK } from "jose";
import type { ExecResult, Io } from "../src/io.ts";

// 偽の登録の token（頭の UUID は作り物）。秘密の部分は 43 字
const SECRET = "s".repeat(43);
export const TOKEN = `ndfm_usr_0190a0b0-0000-7000-8000-00000000000a.mch_0190a0b0-0000-7000-8000-00000000000b.${SECRET}`;
export const MACHINE_ID = "mch_0190a0b0-0000-7000-8000-00000000000b";
const NEW_SECRET = "n".repeat(43);
export const NEW_TOKEN = `ndfm_usr_0190a0b0-0000-7000-8000-00000000000a.mch_0190a0b0-0000-7000-8000-00000000000b.${NEW_SECRET}`;

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type ProofCheck = {
  proof: string | null;
  token: string;
  url: string;
  body: Uint8Array;
  requestNonce: string | null;
  jwk: JWK;
  serverNonce?: string;
  /** 登録の token の秘密の部分（既定は `SECRET`） */
  secret?: string;
  /** 要求の method（既定は `POST`。WebSocket の `$connect` は `GET`） */
  method?: string;
};

/** `verifyDpopRequest`（API 側の照合）に proof を通す */
export async function verifyProof(check: ProofCheck): Promise<DpopVerdict> {
  const subject: DpopSubject = {
    state: "online",
    tokenExpiresAtMs: Date.now() + 86_400_000,
    jkt: await calculateJwkThumbprint(check.jwk, "sha256"),
    tokens: { current: await sha256Hex(check.secret ?? SECRET), unused: null, retired: [] },
    serverNonce: check.serverNonce ?? "server-nonce-0001",
    recentCount: 0,
  };
  return await verifyDpopRequest(
    { token: check.token, proof: check.proof, method: check.method ?? "POST", url: check.url, body: check.body, requestNonce: check.requestNonce },
    { load: async () => subject, isReplayed: async () => false, suspend: async () => "done", notify: async () => undefined },
    { clock: createClock(() => Date.now()) },
  );
}

export type Recorded = { method: string; path: string; headers: IncomingHttpHeaders; body: Buffer };
export type FakeServer = { origin: string; requests: Recorded[]; close(): Promise<void> };

/** 偽の HTTP のサーバー（127.0.0.1 の空きポート）。`handler` が応答を決める */
export async function startServer(
  handler: (req: Recorded, res: ServerResponse, index: number) => void | Promise<void>,
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: Recorded = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(recorded);
      void Promise.resolve(handler(recorded, res, requests.length - 1)).catch(() => {
        res.statusCode = 500;
        res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

/** Homebrew の形の Node.js（`bin/node` が Cellar の版数の入ったパスへのリンク）を `root` の下に作る */
export async function homebrewNode(root: string): Promise<{ cellarNode: string; bin: string; link: string }> {
  const bin = join(root, "homebrew", "bin");
  const cellarBin = join(root, "homebrew", "Cellar", "node", "24.1.0", "bin");
  const cellarNode = join(cellarBin, "node");
  const link = join(bin, "node");
  await mkdir(cellarBin, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(cellarNode, "", { mode: 0o755 });
  await symlink("../Cellar/node/24.1.0/bin/node", link);
  return { cellarNode, bin, link };
}

export type FakeIo = { io: Io; out: string[]; err: string[]; asked: string[] };

export function fakeIo(over: {
  home: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  answers?: string[];
  stdin?: string;
  interactive?: boolean;
}): FakeIo {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const answers = [...(over.answers ?? [])];
  const io: Io = {
    platform: over.platform ?? "linux",
    env: over.env ?? {},
    home: over.home,
    uid: 1000,
    execPath: "/usr/bin/node",
    nodePath: "/usr/bin/node",
    scriptPath: "/tmp/nd-runtime.mjs",
    stdin: Readable.from(over.stdin === undefined ? [] : [over.stdin]),
    interactive: over.interactive ?? false,
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    ask: async (question) => {
      asked.push(question);
      return answers.shift() ?? "";
    },
    exec: async (): Promise<ExecResult> => ({ code: 0, output: "" }),
  };
  return { io, out, err, asked };
}

/**
 * 本物の git を打つテストの環境に足す、git の設定（GIT_CONFIG_COUNT）。`config` の設定に、git の自動の後片付けを切る設定を加える。
 * commit・fetch・merge・push の後に git は自動の maintenance（gc）を裏で（detach して）走らせることがあり、
 * テストの後片付けがそれの書いている最中の .git を消すと ENOTEMPTY で落ちるため、どのテストでも切る。
 * GIT_CONFIG_COUNT は 1 組しか持てないので、ほかの設定もここから渡す
 */
export function gitConfigEnv(config: Readonly<Record<string, string>> = {}): Record<string, string> {
  const entries = Object.entries({ "maintenance.auto": "false", "gc.auto": "0", ...config });
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(entries.length)], ...entries.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])]);
}

/** 束ねるテストが渡す、同梱の Node.js の作り物の版と SHA-256（取得の元を読まない） */
export const FAKE_NODE_DIST = {
  version: "24.0.0",
  sha256: { "darwin-arm64": "1".repeat(64), "darwin-x64": "2".repeat(64), "linux-x64": "3".repeat(64), "linux-arm64": "4".repeat(64) },
  image: `node:24.0.0-alpine@sha256:${"5".repeat(64)}`,
} as const;
