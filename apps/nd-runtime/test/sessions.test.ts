import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkTranscriptPath, isSkipped, listSessions, listSubagents, readStatusFile } from "../src/sessions.ts";
import { sha256Hex } from "../src/tail.ts";
import { addSubagent, jsonlLine, replaceFile, sampleStatus, writeSessionFile, writeStatusFile } from "./fixtures/sessions.ts";

let root: string;
let fake: { relay: string; projects: string };
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-sessions-")));
  fake = { relay: join(root, "relay"), projects: join(root, "relay", "projects") };
  await mkdir(join(fake.projects, "-work-app"), { recursive: true });
  await mkdir(join(fake.relay, "sessions"), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const transcript = (name = "s1"): string => join(fake.projects, "-work-app", `${name}.jsonl`);

describe("listSessions", () => {
  it("役割が organizer と conductor のセッションファイルを、コンテナの ID を付けて返す。*.status.json を読まない", async () => {
    await writeSessionFile(fake.relay, { id: "w-org", role: "organizer", transcriptPath: transcript("a") });
    await writeSessionFile(fake.relay, { id: "w-impl", role: "conductor", transcriptPath: transcript("b") });
    await writeStatusFile(fake.relay, "w-org", sampleStatus());
    const list = await listSessions(fake.relay, "dev-1");
    expect(list.map((s) => [s.containerId, s.sessionId, "role" in s ? s.role : null])).toEqual([
      ["dev-1", "w-impl", "conductor"],
      ["dev-1", "w-org", "organizer"],
    ]);
    expect(list.every((s) => !isSkipped(s))).toBe(true);
  });

  it("relay: false に noRelay が付く。コンテナの ID が書かれていなければ、置き場の ID", async () => {
    await writeSessionFile(fake.relay, { id: "w1", transcriptPath: transcript(), relay: false });
    await writeSessionFile(fake.relay, { id: "w2", transcriptPath: transcript("b"), relay: true, containerId: "dev-1" });
    const [first, second] = await listSessions(fake.relay, "dev-1");
    expect(first).toMatchObject({ sessionId: "w1", containerId: "dev-1", noRelay: true });
    expect(second).toMatchObject({ sessionId: "w2", containerId: "dev-1" });
    expect(second).not.toHaveProperty("noRelay");
  });

  it("1 つの置き場に 3 つのセッションファイルがあれば 3 つ返す", async () => {
    for (const id of ["a1", "a2", "a3"]) await writeSessionFile(fake.relay, { id, transcriptPath: transcript(id) });
    expect(await listSessions(fake.relay, "dev-1")).toHaveLength(3);
  });

  it("書かれたコンテナの ID がディレクトリと違うものを、読まない側に回す", async () => {
    await writeSessionFile(fake.relay, { id: "w1", transcriptPath: transcript(), containerId: "dev-2" });
    expect(await listSessions(fake.relay, "dev-1")).toEqual([{ containerId: "dev-1", sessionId: "w1", skipped: "container_mismatch" }]);
  });

  it("壊れた JSON・形の違うファイル・ファイル名と ID が違うものは read_error で回す。sessions/ が無ければ空", async () => {
    await replaceFile(join(fake.relay, "sessions", "broken.json"), "{");
    await replaceFile(join(fake.relay, "sessions", "wrongrole.json"), JSON.stringify({ session_id: "wrongrole", role: "x", started_at: "2026-12-10T01:00:00Z", transcript_path: "/a.jsonl" }));
    await replaceFile(join(fake.relay, "sessions", "mismatch.json"), JSON.stringify({ session_id: "other", role: "organizer", started_at: "2026-12-10T01:00:00Z", transcript_path: "/a.jsonl" }));
    const list = await listSessions(fake.relay, "dev-1");
    expect(list.map((s) => [s.sessionId, "skipped" in s ? s.skipped : null])).toEqual([
      ["broken", "read_error"],
      ["mismatch", "read_error"],
      ["wrongrole", "read_error"],
    ]);
    expect(await listSessions(join(root, "nothing"), "dev-1")).toEqual([]);
  });

  it("リンクのセッションファイルは開かない", async () => {
    await writeFile(join(root, "elsewhere.json"), JSON.stringify({ session_id: "ln", role: "organizer", started_at: "2026-12-10T01:00:00Z", transcript_path: "/a.jsonl" }));
    await symlink(join(root, "elsewhere.json"), join(fake.relay, "sessions", "ln.json"));
    expect(await listSessions(fake.relay, "dev-1")).toEqual([{ containerId: "dev-1", sessionId: "ln", skipped: "read_error" }]);
  });
});

describe("readStatusFile", () => {
  it("statusline の見本のファイルの値と SHA-256 を返す", async () => {
    const value = sampleStatus();
    const path = await writeStatusFile(fake.relay, "w1", value);
    const result = await readStatusFile(path);
    expect(result).toEqual({ ok: true, value, sha256: sha256Hex(JSON.stringify(value)) });
  });

  it("4,096 バイトちょうどを読み、4,097 バイトで status_too_large", async () => {
    const base = JSON.stringify({ schema: 1, effort: "" });
    const exact = JSON.stringify({ schema: 1, effort: "e".repeat(4096 - base.length) });
    expect(Buffer.byteLength(exact)).toBe(4096);
    const path = await writeStatusFile(fake.relay, "w1", exact);
    expect((await readStatusFile(path)).ok).toBe(true);
    await writeStatusFile(fake.relay, "w2", exact + " ");
    expect(await readStatusFile(join(fake.relay, "sessions", "w2.status.json"))).toEqual({ ok: false, reason: "status_too_large" });
  });

  it("JSON の配列・壊れた JSON は status_invalid、リンクは symlink、無ければ missing", async () => {
    await writeStatusFile(fake.relay, "arr", "[1]");
    await writeStatusFile(fake.relay, "bad", "{");
    expect(await readStatusFile(join(fake.relay, "sessions", "arr.status.json"))).toEqual({ ok: false, reason: "status_invalid" });
    expect(await readStatusFile(join(fake.relay, "sessions", "bad.status.json"))).toEqual({ ok: false, reason: "status_invalid" });
    await writeFile(join(root, "real.json"), "{}");
    await symlink(join(root, "real.json"), join(fake.relay, "sessions", "ln.status.json"));
    expect(await readStatusFile(join(fake.relay, "sessions", "ln.status.json"))).toEqual({ ok: false, reason: "symlink" });
    expect(await readStatusFile(join(fake.relay, "sessions", "none.status.json"))).toEqual({ ok: false, reason: "missing" });
  });
});

describe("checkTranscriptPath", () => {
  it("置き場の下の .jsonl を通し、ファイルの ID が実パスから作られる", async () => {
    await writeFile(transcript(), jsonlLine(1));
    const result = await checkTranscriptPath(transcript(), [fake.projects]);
    expect(result).toMatchObject({ ok: true, fileId: sha256Hex(transcript()).slice(0, 16), path: transcript() });
  });

  it("/nd-relay/<コンテナの ID>/ の形の置き場（一時のディレクトリで作る）の下を通す", async () => {
    const base = join(root, "nd-relay", "dev-1");
    await mkdir(join(base, "projects", "p"), { recursive: true });
    await mkdir(join(base, "accounts", "a1", "projects", "p"), { recursive: true });
    await writeFile(join(base, "projects", "p", "x.jsonl"), "");
    await writeFile(join(base, "accounts", "a1", "projects", "p", "y.jsonl"), "");
    const roots = [join(base, "projects"), join(base, "accounts", "a1", "projects")];
    expect((await checkTranscriptPath(join(base, "projects", "p", "x.jsonl"), roots)).ok).toBe(true);
    expect((await checkTranscriptPath(join(base, "accounts", "a1", "projects", "p", "y.jsonl"), roots)).ok).toBe(true);
  });

  it("範囲の外・.. を含むパス・シンボリックリンク・.jsonl でないファイルを通さない", async () => {
    await writeFile(join(root, "outside.jsonl"), "");
    expect(await checkTranscriptPath(join(root, "outside.jsonl"), [fake.projects])).toEqual({ ok: false, reason: "outside_projects" });
    await writeFile(transcript(), "");
    expect(await checkTranscriptPath(`${fake.projects}/-work-app/../-work-app/s1.jsonl`, [fake.projects])).toEqual({ ok: false, reason: "outside_projects" });
    await symlink(join(root, "outside.jsonl"), transcript("ln"));
    expect(await checkTranscriptPath(transcript("ln"), [fake.projects])).toEqual({ ok: false, reason: "symlink" });
    await writeFile(join(fake.projects, "-work-app", "notes.txt"), "");
    expect(await checkTranscriptPath(join(fake.projects, "-work-app", "notes.txt"), [fake.projects])).toEqual({ ok: false, reason: "not_jsonl" });
    // 途中のディレクトリのリンクが外を指す
    await mkdir(join(root, "elsewhere"), { recursive: true });
    await writeFile(join(root, "elsewhere", "z.jsonl"), "");
    await symlink(join(root, "elsewhere"), join(fake.projects, "linkdir"));
    expect(await checkTranscriptPath(join(fake.projects, "linkdir", "z.jsonl"), [fake.projects])).toEqual({ ok: false, reason: "outside_projects" });
    expect(await checkTranscriptPath("relative/s.jsonl", [fake.projects])).toEqual({ ok: false, reason: "outside_projects" });
  });

  it("ほかのコンテナの projects/ の下のパスを通さない", async () => {
    const a = join(root, "nd-relay", "dev-a", "projects");
    const b = join(root, "nd-relay", "dev-b", "projects");
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    await writeFile(join(b, "x.jsonl"), "");
    expect(await checkTranscriptPath(join(b, "x.jsonl"), [a])).toEqual({ ok: false, reason: "outside_projects" });
  });

  it("まだ無いファイルは missing", async () => {
    expect(await checkTranscriptPath(transcript("later"), [fake.projects])).toEqual({ ok: false, reason: "missing" });
  });
});

describe("listSubagents", () => {
  it("本体の会話ログの隣の agent-<ID>.jsonl を、.meta.json の呼び出しの ID を付けて返す。置き場が無ければ空", async () => {
    await writeFile(transcript(), "");
    expect(await listSubagents(transcript(), [fake.projects])).toEqual([]);
    const a = await addSubagent(transcript(), "a1", jsonlLine(1), "toolu_01");
    const b = await addSubagent(transcript(), "b2", jsonlLine(2));
    const logs = await listSubagents(transcript(), [fake.projects]);
    expect(logs.map((l) => [l.agentId, l.toolUseId, l.check.path])).toEqual([
      ["a1", "toolu_01", a],
      ["b2", undefined, b],
    ]);
  });

  it.skipIf(process.getuid?.() === 0)("置き場があるのに読めなければ、空とせず、理由を渡す", async () => {
    await writeFile(transcript(), "");
    const dir = join(await addSubagent(transcript(), "a1", jsonlLine(1)), "..");
    await chmod(dir, 0o000);
    const reasons: string[] = [];
    const logs = await listSubagents(transcript(), [fake.projects], (reason) => reasons.push(reason)).finally(() => chmod(dir, 0o755));
    expect([logs, reasons]).toEqual([[], ["read_error"]]);
  });

  it("リンク・置き場の外を指すディレクトリのリンク・.jsonl でないファイル・ID の形の違う名前を返さない", async () => {
    const outside = join(root, "outside.jsonl");
    await writeFile(outside, jsonlLine(1));
    const ok = await addSubagent(transcript(), "ok", jsonlLine(1));
    const dir = join(ok, "..");
    await symlink(outside, join(dir, "agent-ln.jsonl"));
    await writeFile(join(dir, "agent-x.txt"), "");
    await writeFile(join(dir, "agent-a#b.jsonl"), "");
    await writeFile(join(dir, "other.jsonl"), "");
    await mkdir(join(dir, "agent-dir.jsonl"));
    const reasons: string[] = [];
    const logs = await listSubagents(transcript(), [fake.projects], (reason) => reasons.push(reason));
    expect(logs.map((l) => l.agentId)).toEqual(["ok"]);
    expect(reasons.sort()).toEqual(["not_jsonl", "symlink"]);

    // subagents/ がリンクなら、置き場の外を指すものも、置き場の中の別の会話を指すものも返さない
    await mkdir(join(root, "elsewhere"));
    await writeFile(join(root, "elsewhere", "agent-z.jsonl"), "");
    for (const [name, target] of [["s2", join(root, "elsewhere")], ["s3", dir]] as const) {
      await mkdir(transcript(name).slice(0, -".jsonl".length));
      await symlink(target, join(transcript(name).slice(0, -".jsonl".length), "subagents"));
      expect(await listSubagents(transcript(name), [fake.projects])).toEqual([]);
    }
  });
});
