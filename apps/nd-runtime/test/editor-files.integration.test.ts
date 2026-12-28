import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { SessionEditorInstruction } from "@nd-factory/contracts/machine-endpoint";
import { EDITOR_FILE_EVENT_CHANNEL } from "@nd-factory/core/editor-files";
import { createRelayEndpoint, RELAY_KINDS, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { createCommandRunner } from "../src/command.ts";
import { createEditorLinks, type EditorExec, type EditorLinks } from "../src/editor.ts";
import { sessionNames } from "../src/session-containers.ts";
import { createSessionTerminals } from "../src/session-terminals.ts";
import { createLinkWorld, type LinkWorld } from "./fixtures/session-links.ts";
import { MACHINE_ID } from "./support.ts";

// エディターのファイルの操作の通し（session-editor-files.md。#1737）。
// 本物のコンテナ（ポートの公開なし・--cap-drop ALL・no-new-privileges）に、手元の session.sh と束ねた nd ランタイムを置き、
// 本物の nd ランタイムのつなぎ（createEditorLinks）が docker exec -i を 1 本だけ打って、一覧・読む・書く・名前の変更・名前の検索・中身の検索・変わった知らせを運ぶ。
// 中継は、通の中身を開かずにブラウザーの側の片端へ渡す偽を置く。
// イメージは ND_SESSION_IMAGE（無ければ bash・git・node の入った node:bookworm）。打つには Docker が要る

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SESSION_SCRIPT = join(ROOT, "apps/nd-runtime/session/session.sh");
const IMAGE = process.env["ND_SESSION_IMAGE"] ?? "public.ecr.aws/docker/library/node:bookworm";
const SESSION = `ses_00000000-0000-7000-8000-${randomBytes(6).toString("hex")}`;
const CONTAINER = sessionNames(SESSION, MACHINE_ID).container;
const WORKSPACE = "/work/demo";
const PLAIN = "plain-text-must-not-leak";
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

function docker(args: readonly string[], input?: string): string {
  const result = spawnSync("docker", [...args], { encoding: "utf8", input, timeout: 120_000 });
  if (result.status !== 0) throw new Error(`docker ${args[0] ?? ""} が失敗した: ${result.stderr}`);
  return result.stdout;
}

const inContainer = (script: string, ...args: string[]): string => docker(["exec", "-i", CONTAINER, "bash", "-c", script, "bash", ...args]);

const execInContainer = async (args: readonly string[]): Promise<EditorExec> => {
  const child = spawn("docker", [...args], { stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => undefined);
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  stream.on("error", () => undefined);
  return { stream, kill: () => void child.kill("SIGKILL") };
};

describe("エディターのファイルの操作の通し", () => {
  let relay: WebSocketServer;
  let world: LinkWorld;
  let links: EditorLinks;
  let endpoint: RelayEndpoint;
  const got: RelayItem[] = [];
  const frames: string[] = [];
  const logged: string[] = [];

  beforeAll(async () => {
    // nd ランタイムを、配布物と同じ入口で 1 つのファイルに束ね、コンテナの中のイメージの版の置き場に写す
    const out = await mkdtemp(join(tmpdir(), "nd-editor-files-it-"));
    const bundle = join(out, "nd-runtime.mjs");
    await build({
      stdin: { contents: 'import { main } from "./src/main.ts";\nprocess.exitCode = await main(process.argv.slice(2), process.env);\n', resolveDir: join(ROOT, "apps/nd-runtime"), sourcefile: "entry.ts", loader: "ts" },
      absWorkingDir: join(ROOT, "apps/nd-runtime"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      outfile: bundle,
      // 配布物の束ね（scripts/bundle.ts）が入れる値。ファイルの操作は使わないので、作り物の値を入れる
      define: { __ND_RUNTIME_VERSION__: '"0.0.0-test"', __ND_SE_HELPER_SOURCE__: '""', __ND_SESSION_FILES__: "{}", __ND_SESSION_IMAGE__: '""' },
      banner: { js: 'import { createRequire as __ndCreateRequire } from "node:module"; const require = __ndCreateRequire(import.meta.url);' },
      logLevel: "silent",
    });
    docker(["run", "-d", "--name", CONTAINER, "--label", `dev.nd-factory.machine=${MACHINE_ID}`, "--label", "dev.nd-factory.role=session", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "node", "--tmpfs", "/work:exec,uid=1000,gid=1000", "--entrypoint", "sleep", IMAGE, "infinity"]);
    docker(["exec", "-u", "0", CONTAINER, "sh", "-c", "mkdir -p /opt/nd-session"]);
    docker(["exec", "-u", "0", "-i", CONTAINER, "sh", "-c", "cat > /opt/nd-session/session.sh"], await readFile(SESSION_SCRIPT, "utf8"));
    docker(["exec", "-u", "0", "-i", CONTAINER, "sh", "-c", "cat > /opt/nd-session/nd-runtime.mjs"], await readFile(bundle, "utf8"));
    await rm(out, { recursive: true, force: true });
    // サブリポジトリ acme/api は clone があり、acme/later はまだ無い
    const project = { name: "demo", consultation: false, repositories: [{ github_repo: "acme/demo", primary: true }, { github_repo: "acme/api", primary: false }, { github_repo: "acme/later", primary: false }], secrets: [], clouds: [] };
    docker(["exec", "-u", "0", "-i", CONTAINER, "sh", "-c", "cat > /opt/nd-session/project.json"], JSON.stringify(project));
    inContainer(`set -e; mkdir -p "$1"; cd "$1"; git init -q .; printf 'api file\\n' > notes.txt`, "/work/api");
    inContainer(
      `set -e; mkdir -p "$1/src" /work/outside; cd "$1"; git init -q .
       printf 'export const needle = 1;\\n' > src/lib.ts
       printf '${PLAIN} needle\\n' > notes.txt
       printf 'TOKEN=needle\\n' > .env
       printf 'outside\\n' > /work/outside/secret.txt
       ln -s /work/outside/secret.txt out-link.txt
       git add src/lib.ts`,
      WORKSPACE,
    );

    relay = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => relay.on("listening", resolve));
    const relayUrl = `ws://127.0.0.1:${(relay.address() as { port: number }).port}/acme-test-ws`;
    const runtime = new Promise<[WebSocket, IncomingMessage]>((resolve) => relay.once("connection", (ws, req) => resolve([ws, req])));
    world = await createLinkWorld("コンテナの部分", [], { docker: createCommandRunner("docker"), exec: execInContainer });
    links = createEditorLinks({
      links: world.links,
      omitted: async () => ({ ok: false, error: "not_found" }),
      terminals: createSessionTerminals({ links: world.links, log: () => undefined, onUnlinked: () => undefined }),
      log: (kind, fields) => void logged.push(JSON.stringify({ kind, fields })),
    });
    links.accept([{ session_id: SESSION, editor_id: "edt_00000000-0000-7000-8000-000000000002", repository: "acme/demo", relay_url: relayUrl, ticket: "T".repeat(43) } as SessionEditorInstruction]);
    const [ws] = await runtime;
    endpoint = await createRelayEndpoint("browser", { send: (text) => ws.send(text) }, (items) => got.push(...items));
    ws.on("message", (data: Buffer) => {
      frames.push(data.toString("utf8"));
      void endpoint.receive(data.toString("utf8"));
    });
    endpoint.start();
  }, 300_000);

  afterAll(async () => {
    links?.closeAll();
    await world?.close();
    endpoint?.close();
    if (relay !== undefined) await new Promise((resolve) => relay.close(resolve));
    spawnSync("docker", ["rm", "-f", CONTAINER]);
  });

  let next = 1;
  async function request(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const channel = next;
    next += 1;
    endpoint.send({ channel, kind: RELAY_KINDS.files, data: new TextEncoder().encode(JSON.stringify(body)) });
    await vi.waitFor(() => expect(got.some((item) => item.channel === channel)).toBe(true), { timeout: 30_000, interval: 20 });
    return JSON.parse(new TextDecoder().decode(got.find((item) => item.channel === channel)?.data)) as Record<string, unknown>;
  }

  it("一覧・読む・書く・名前の変更・名前の検索・中身の検索・変わった知らせが通り、作業場所の外は断る。中継とログに中身は平文で出ない", async () => {
    const list = await request({ op: "list", path: "" });
    expect(list).toMatchObject({ ok: true });
    expect(list["entries"]).toEqual(expect.arrayContaining([{ name: "src", kind: "directory" }, { name: "notes.txt", kind: "file" }, { name: "out-link.txt", kind: "outside" }]));
    expect(list["entries"]).not.toContainEqual(expect.objectContaining({ name: ".git" }));

    const read = await request({ op: "read", path: "notes.txt" });
    expect(read).toMatchObject({ ok: true, content: `${PLAIN} needle\n`, sha256: sha(`${PLAIN} needle\n`) });
    expect(await request({ op: "read", path: "out-link.txt" })).toEqual({ ok: false, error: "outside" });
    expect(await request({ op: "read", path: ".git/config" })).toEqual({ ok: false, error: "outside" });

    // 同じ 1 本で、サブリポジトリの同じ名前のファイルを別に読む
    const others = [{ repo: "acme/api", cloned: true }, { repo: "acme/later", cloned: false }];
    expect(list["others"]).toEqual(others);
    expect(await request({ op: "read", path: "/acme/api/notes.txt" })).toMatchObject({ ok: true, content: "api file\n" });
    expect(await request({ op: "read", path: "/acme/later/notes.txt" })).toEqual({ ok: false, error: "outside" });

    expect(await request({ op: "watch", paths: ["notes.txt"] })).toEqual({ ok: true, others });
    expect(await request({ op: "write", path: "notes.txt", content: `${PLAIN} saved\n`, base: read["sha256"] })).toMatchObject({ ok: true, sha256: sha(`${PLAIN} saved\n`) });
    expect(inContainer('cat "$1/notes.txt"', WORKSPACE)).toBe(`${PLAIN} saved\n`);
    // 古い要約値での保存は書かない
    expect(await request({ op: "write", path: "notes.txt", content: "stale\n", base: read["sha256"] })).toEqual({ ok: false, error: "conflict", sha256: sha(`${PLAIN} saved\n`) });

    expect(await request({ op: "find", query: "lib" })).toMatchObject({ ok: true, paths: ["src/lib.ts"] });
    const grep = await request({ op: "grep", query: "needle" });
    expect((grep["matches"] as { path: string }[]).map((one) => one.path)).toEqual(["src/lib.ts"]);

    // AI が同じ大きさの中身へ書き換えても知らせる
    inContainer(`printf '${PLAIN} ai-ed\\n' > "$1/notes.txt"`, WORKSPACE);
    await vi.waitFor(() => expect(got.some((item) => item.channel === EDITOR_FILE_EVENT_CHANNEL)).toBe(true), { timeout: 15_000, interval: 50 });
    expect(JSON.parse(new TextDecoder().decode(got.find((item) => item.channel === EDITOR_FILE_EVENT_CHANNEL)?.data))).toEqual({ event: "changed", path: "notes.txt", sha256: sha(`${PLAIN} ai-ed\n`) });

    // 名前の変更。同じ名前・外を指すリンク・.git の中・受けない名前を断り、変えた後は新しい名前の書き換えだけが届く
    const refused = [["notes.txt", ".env", "exists"], ["out-link.txt", "moved.txt", "outside"], [".git/config", "moved.txt", "outside"], ["src", "moved", "not_found"], ["notes.txt", "../moved.txt", "invalid"]];
    for (const [path, name, error] of refused) expect(await request({ op: "rename", path, name }), `${path} → ${name}`).toEqual({ ok: false, error });
    expect(inContainer('cat "$1/notes.txt" "$1/.env" /work/outside/secret.txt', WORKSPACE)).toBe(`${PLAIN} ai-ed\nTOKEN=needle\noutside\n`);
    got.length = 0;
    expect(await request({ op: "rename", path: "notes.txt", name: "memo.txt" })).toEqual({ ok: true, others });
    expect(inContainer('cd "$1"; ls', WORKSPACE).split("\n")).toEqual(expect.arrayContaining(["memo.txt"]));
    expect(inContainer('cd "$1"; ls', WORKSPACE)).not.toContain("notes.txt");
    inContainer(`printf '${PLAIN} again\\n' > "$1/memo.txt"`, WORKSPACE);
    await vi.waitFor(() => expect(got.some((item) => item.channel === EDITOR_FILE_EVENT_CHANNEL)).toBe(true), { timeout: 15_000, interval: 50 });
    const told = got.filter((item) => item.channel === EDITOR_FILE_EVENT_CHANNEL).map((item) => JSON.parse(new TextDecoder().decode(item.data)) as { path: string });
    expect(told).toEqual([{ event: "changed", path: "memo.txt", sha256: sha(`${PLAIN} again\n`) }]);

    for (const text of [PLAIN, "notes.txt", "memo.txt", "needle"]) {
      expect(frames.join("\n")).not.toContain(text);
      expect(logged.join("\n")).not.toContain(text);
    }
  }, 120_000);
});
