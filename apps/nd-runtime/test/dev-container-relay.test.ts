import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import type { ProjectDocumentPlace } from "@nd-factory/contracts/machine-endpoint";
import type { DevContainerCommand } from "@nd-factory/contracts/runtime-channel/dev-containers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectDevCommand, collectUserCommand, type CollectResult, type RunAsUser } from "../src/collect.ts";
import { hookSettingsText } from "../src/hook-settings.ts";
import type { DevContainerChoice } from "../src/state.ts";
import { API, type Box, devWorld, EMPTY, idOf, ME, WEB } from "./fixtures/dev-containers.ts";
import { jsonlLine } from "./fixtures/sessions.ts";

// 開発コンテナを作り直さずに、中の会話を集める部分（#793）。本物の docker は打たず、打ったコマンドと標準入力を見る

let tmp: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-dev-relay-")));
  await writeFile(join(tmp, "nd-runtime.mjs"), "// 配布物の見本\n");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const setup = (boxes: Box[], choices: readonly DevContainerChoice[] = []) => devWorld(tmp, boxes, choices);

describe("nd ランタイムのコンテナが頼んだ、決まったコマンド", () => {
  const NONE: ReadonlySet<string> = new Set();
  const COLLECT: DevContainerCommand = { kind: "collect", request: { op: "collect", cursors: [], max_bytes: 1 } };
  const MESSAGE: DevContainerCommand = { kind: "collect", request: { op: "message", container_id: "web", session_id: "w-1", message: { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", text: "続けて" } } };
  const CLEAR: DevContainerCommand = { kind: "collect", request: { op: "message", container_id: "web", session_id: "w-1", message: null } };

  it("持ち主が表示を始めたコンテナにだけ打ち、やめた後は、置いたものを消すコマンドだけを打つ", async () => {
    const at = setup([WEB, API]);
    await at.pass();
    expect(await at.relay.run(NONE, true, WEB.id, { kind: "install" })).toBeNull();
    at.want(WEB.id, true);
    await at.pass();
    at.world.ran.length = 0;
    expect(await at.relay.run(NONE, true, WEB.id, { kind: "install" })).toMatchObject({ code: 0 });
    expect(await at.relay.run(NONE, true, WEB.id, COLLECT)).toMatchObject({ code: 0 });
    expect(await at.relay.run(NONE, true, WEB.id, { kind: "uninstall" })).toBeNull();
    for (const command of [{ kind: "install" }, { kind: "uninstall" }, COLLECT] satisfies DevContainerCommand[]) expect(await at.relay.run(NONE, true, API.id, command)).toBeNull();
    expect(at.ran()).toEqual([[WEB.id, "install"], [WEB.id, "collect"]]);

    at.want(WEB.id, false);
    await at.pass();
    at.world.ran.length = 0;
    expect(await at.relay.run(NONE, true, WEB.id, COLLECT)).toBeNull();
    expect(await at.relay.run(NONE, true, WEB.id, { kind: "uninstall" })).toMatchObject({ code: 0 });
    expect(at.ran()).toEqual([[WEB.id, "uninstall"]]);
  });

  it("持ち主が送信を許していなければ会話へ何も置かず、今は自分のものと確かめられなければ何も打たない", async () => {
    const at = setup([WEB]);
    at.want(WEB.id, true);
    await at.pass();
    at.world.ran.length = 0;
    expect(await at.relay.run(NONE, false, WEB.id, MESSAGE)).toBeNull();
    expect(await at.relay.run(NONE, true, WEB.id, MESSAGE)).toMatchObject({ code: 0 });
    // コンテナを起こしたフォルダが、ほかの人のものになった
    at.world.owner = 0;
    expect(await at.relay.run(NONE, true, WEB.id, COLLECT)).toBeNull();
    expect(at.ran()).toEqual([[WEB.id, "collect"]]);
  });

  it("送信の許しを取り消した後も、置いてあった文の片付けは行う", async () => {
    const at = setup([WEB]);
    at.want(WEB.id, true);
    await at.pass();
    expect(await at.relay.run(NONE, false, WEB.id, CLEAR)).toMatchObject({ code: 0 });
  });

  it("nd ランタイムを起こし直した直後は、まだ調べていなくても、前に置いたコンテナを読める。置き直しは調べた後にだけ行う", async () => {
    const before = setup([WEB]);
    before.want(WEB.id, true);
    await before.pass();
    const at = setup([WEB, API], before.relay.choices());
    expect(await at.relay.run(NONE, true, WEB.id, COLLECT)).toMatchObject({ code: 0 });
    expect(await at.relay.run(NONE, true, WEB.id, { kind: "install" })).toBeNull();
    expect(await at.relay.run(NONE, true, API.id, COLLECT)).toBeNull();
  });
});

describe("置く・消す", () => {
  it("選んだコンテナにだけ 1 回置き、会話のコンテナの ID を返す。選ばなければ、中では何も動かさない", async () => {
    const at = setup([WEB, API]);
    await at.pass();
    expect(at.ran()).toEqual([]);
    at.want(WEB.id, true);
    const listed = await at.pass();
    await at.pass();
    expect(at.ran()).toEqual([[WEB.id, "install"]]);
    expect(at.world.ran[0]!.input).toBe(await readFile(join(tmp, "nd-runtime.mjs"), "utf8"));
    expect(listed.map((c) => [c.name, c.state, c.container_id])).toEqual([["api-dev-1", "not_installed", undefined], ["web-dev-1", "shown", expect.stringMatching(/^web-dev-1-[0-9a-f]{6}$/)]]);
  });

  it("置く設定は hook だけで、利用者の statusLine を隠す statusLine を持たない", () => {
    const settings = JSON.parse(hookSettingsText("run hook")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    expect(Object.keys(settings)).toEqual(["hooks"]);
    expect(settings.hooks["SessionStart"]?.map((group) => group.hooks[0]?.command)).toEqual(["run hook", "run hook wait"]);
  });

  it("一覧に無い ID は、何もしない", async () => {
    const at = setup([WEB]);
    at.want(idOf(9), true);
    await at.pass();
    expect([at.ran(), at.relay.choices()]).toEqual([[], []]);
  });

  it("調べた後に自分のものでなくなっていれば、置かずに失敗とし、次の回にやり直す", async () => {
    const at = setup([WEB]);
    at.want(WEB.id, true);
    at.world.afterScan = () => (at.world.owner = 2000);
    expect(await at.pass()).toMatchObject([{ state: "install_failed" }]);
    expect([at.ran(), at.world.problems]).toEqual([[], ["install_failed"]]);
    at.world.afterScan = () => undefined;
    at.world.owner = ME;
    expect(await at.pass()).toMatchObject([{ state: "shown" }]);
  });

  it("作り直したコンテナと、起動し直したコンテナに、選び直さなくても置き直し、会話のコンテナの ID を保つ。nd ランタイムを起こし直しても続く", async () => {
    const at = setup([WEB]);
    at.want(WEB.id, true);
    const [first] = await at.pass();
    at.world.boxes = [{ ...WEB, id: idOf(5) }];
    expect(await at.pass()).toMatchObject([{ docker_container_id: idOf(5), state: "shown", container_id: first!.container_id }]);
    expect(at.world.recreated).toEqual([first!.container_id]);
    at.world.boxes = [{ ...WEB, id: idOf(5), startedAt: "t2" }];
    await at.pass();
    expect(at.ran()).toEqual([[WEB.id, "install"], [idOf(5), "install"], [idOf(5), "install"]]);
    const again = setup([{ ...WEB, id: idOf(6) }], at.relay.choices());
    expect(await again.pass()).toMatchObject([{ state: "shown", container_id: first!.container_id }]);
  });

  it("やめると、置いたものを 1 回消して未設置に戻す。消せない間は表示中のままにする", async () => {
    const at = setup([WEB]);
    at.want(WEB.id, true);
    await at.pass();
    at.want(WEB.id, false);
    at.world.code = 1;
    expect(await at.pass()).toMatchObject([{ state: "shown" }]);
    at.world.code = 0;
    expect((await at.pass())[0]).toEqual({ docker_container_id: WEB.id, name: "web-dev-1", source: { kind: "compose", name: "web" }, state: "not_installed" });
    await at.pass();
    expect(at.ran().map(([, kind]) => kind)).toEqual(["install", "uninstall", "uninstall"]);
    expect(await at.relay.collect(new Set(), [], undefined)).toEqual([]);
  });
});

describe("ラベルで表示する（#794）", () => {
  const LABELED: Box = { ...WEB, labels: { ...WEB.labels, "dev.nd-factory.dev-container": "show" } };

  it("自分のものでラベルのあるコンテナには、選ばなくても置く。ほかの人のものと、値の違うラベルには置かない", async () => {
    const at = setup([LABELED, { ...API, labels: { ...API.labels, "dev.nd-factory.dev-container": "hide" } }]);
    expect((await at.pass()).map((c) => [c.name, c.state])).toEqual([["api-dev-1", "not_installed"], ["web-dev-1", "shown"]]);
    expect(at.ran()).toEqual([[WEB.id, "install"]]);
    const others = setup([LABELED]);
    others.world.owner = 2000;
    expect(await others.pass()).toEqual([]);
    expect(others.ran()).toEqual([]);
  });

  it("「表示を終了する」を優先し、作り直しても、nd ランタイムを起こし直しても、置き直さない", async () => {
    const at = setup([LABELED]);
    await at.pass();
    at.want(WEB.id, false);
    expect(await at.pass()).toMatchObject([{ state: "not_installed" }]);
    at.world.boxes = [{ ...LABELED, id: idOf(5) }];
    expect(await at.pass()).toMatchObject([{ state: "not_installed" }]);
    const again = setup([{ ...LABELED, id: idOf(6) }], at.relay.choices());
    expect(await again.pass()).toMatchObject([{ state: "not_installed" }]);
    expect([...at.ran(), ...again.ran()].filter(([, kind]) => kind === "install")).toHaveLength(1);
  });

  it("選びの記録を失っていても、フロントでやめたコンテナには置かない", async () => {
    const at = setup([LABELED]);
    at.want(WEB.id, false);
    expect(await at.pass()).toMatchObject([{ state: "not_installed" }]);
    expect(at.ran().map(([, kind]) => kind)).not.toContain("install");
  });
});

/** 会話を表示しているコンテナと、その中の会話の見本 */
const shown = async () => {
  const at = setup([WEB]);
  at.want(WEB.id, true);
  const containerId = (await at.pass())[0]!.container_id!;
  at.world.ran.length = 0;
  const session = (container_id: string, id: string) => ({ container_id, file: { session_id: id, transcript_path: `/root/.claude/projects/-work-app/${id}.jsonl` }, subagents: [] });
  return { ...at, containerId, session };
};

describe("読む", () => {
  it("会話ログのパスにコンテナの ID を付けて返し、渡すときは外す。ほかのコンテナの ID を名乗る会話は捨てる", async () => {
    const at = await shown();
    const path = "/root/.claude/projects/-work-app/a.jsonl";
    at.world.answer = { ...EMPTY, sessions: [at.session(at.containerId, "a"), at.session("other-a1b2c3", "b")] };
    const [read] = await at.relay.collect(new Set(), [{ container_id: at.containerId, path: `${at.containerId}:${path}`, device: 1, inode: 2, offset: 0 }, { container_id: "other-a1b2c3", path: "other-a1b2c3:/x.jsonl", device: 1, inode: 2, offset: 0 }], undefined);
    expect(read).toMatchObject({ containerId: at.containerId, fresh: true, result: { containers: [{ container_id: at.containerId, docker_container_id: WEB.id }] } });
    expect(read!.result.sessions.map((s) => "file" in s && s.file["transcript_path"])).toEqual([`${at.containerId}:${path}`]);
    expect(JSON.parse(at.world.ran[0]!.input)).toMatchObject({ op: "collect", cursors: [{ path }] });
  });

  it("自分のものでなくなったコンテナの中では、読むコマンドも動かさず、会話も返さない", async () => {
    const at = await shown();
    at.world.owner = 2000;
    expect(await at.relay.collect(new Set(), [], undefined)).toEqual([]);
    expect(at.ran()).toEqual([]);
  });

  it("答えと文は、表示しているコンテナのうち、今も自分のものへだけ渡す（#794）", async () => {
    const at = await shown();
    const state = { session_id: "a", phase: "idle", message: null, handed: null } as const;
    const message = { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", text: "続けて" };
    at.world.answer = { op: "message", state };
    expect(await at.relay.message(new Set(), { container_id: at.containerId, session_id: "a" }, message)).toEqual(state);
    expect(JSON.parse(at.world.ran[0]!.input)).toEqual({ op: "message", container_id: at.containerId, session_id: "a", message });
    at.world.answer = { op: "answer" };
    const question = { container_id: at.containerId, session_id: "a", question_id: `${"0".repeat(32)}-1` };
    expect(await at.relay.answer(new Set(), question, { input_id: message.input_id, answers: ["A"] })).toBe(true);
    at.world.ran.length = 0;
    expect(await at.relay.answer(new Set(), { ...question, container_id: "other-a1b2c3" }, null)).toBe(false);
    at.world.owner = 2000;
    expect(await at.relay.message(new Set(), { container_id: at.containerId, session_id: "a" }, message)).toBeNull();
    expect(at.ran()).toEqual([]);
  });

  it("この回に読めなければ、前の回の会話の一覧を返す", async () => {
    const at = await shown();
    at.world.answer = { ...EMPTY, sessions: [at.session(at.containerId, "a")] };
    const [before] = await at.relay.collect(new Set(), [], undefined);
    at.world.code = 1;
    const [after] = await at.relay.collect(new Set(), [], undefined);
    expect(after).toMatchObject({ fresh: false, result: { sessions: before!.result.sessions } });
    expect(at.world.problems).toEqual(["not_read"]);
  });
});

// 現状固定: 構造を変える前の実装の出力をそのまま期待値にした（#3294）
describe("読んだ結果の形と、画像を渡すこと", () => {
  it("一度も読めていなければ、会話が終わったと取り違えないよう、読めないと知らせる", async () => {
    const at = await shown();
    at.world.code = 1;
    expect(await at.relay.collect(new Set(), [], undefined)).toEqual([
      {
        containerId: at.containerId,
        fresh: false,
        result: {
          op: "collect",
          containers: [{ container_id: at.containerId, container_json: true, container_name: "web-dev-1", changed_at: null, docker_container_id: WEB.id }],
          sessions: [{ container_id: at.containerId, skipped: "unreadable" }],
          statuses: [],
          reads: [],
          questions: [],
          messages: [],
          changed_logs: [],
        },
      },
    ]);
  });

  it("読んだ中身と変わった会話ログにもコンテナの ID を付け、読めなかった回の結果には残さない", async () => {
    const at = await shown();
    const read = { path: "/a.jsonl", device: 1, inode: 2, offset: 0, size: 1, body: "", prev_tail_sha256: "" } as const;
    const log = { path: "/a.jsonl", size: 1, modified_at: 5, created_at: 0 };
    at.world.answer = { ...EMPTY, reads: [read], changed_logs: [{ container_id: at.containerId, logs: [log] }, { container_id: "other-a1b2c3", logs: [log] }] };
    const path = `${at.containerId}:/a.jsonl`;
    const [first] = await at.relay.collect(new Set(), [], 5);
    expect(JSON.parse(at.world.ran[0]!.input)).toMatchObject({ op: "collect", cursors: [], changed_since: 5 });
    expect(first!.result).toMatchObject({ reads: [{ ...read, path }], changed_logs: [{ container_id: at.containerId, logs: [{ ...log, path }] }] });
    at.world.code = 1;
    const [second] = await at.relay.collect(new Set(), [], undefined);
    expect(second).toMatchObject({ fresh: false, result: { reads: [], changed_logs: [] } });
  });

  it("画像は、表示しているコンテナへだけ渡し、書いたパスを返す", async () => {
    const at = await shown();
    const to = { container_id: at.containerId, session_id: "a", input_id: "inp_0190a0b0-0000-7000-8000-000000000001" };
    const image = { number: 1, extension: "png", body: "cG5n" } as const;
    at.world.answer = { op: "image", path: "/images/1.png" };
    expect(await at.relay.image(new Set(), to, image)).toBe("/images/1.png");
    expect(JSON.parse(at.world.ran[0]!.input)).toEqual({ op: "image", ...to, ...image });
    // 頼んだものと違う種類の答えは、渡せなかったとみなす
    at.world.answer = { op: "answer" };
    expect(await at.relay.image(new Set(), to, image)).toBeNull();
    expect(await at.relay.image(new Set(), { ...to, container_id: "other-a1b2c3" }, image)).toBeNull();
  });
});

describe("持ち主の選びの記録", () => {
  // 現状固定: 構造を変える前の実装の出力をそのまま期待値にした（#3294）
  it("同じ単位のコンテナが 2 つ動いていれば、一覧の先のものだけに置く", async () => {
    const at = setup([WEB, { ...WEB, id: idOf(5) }]);
    at.want(WEB.id, true);
    expect((await at.pass()).map((c) => [c.docker_container_id, c.state])).toEqual([[WEB.id, "shown"], [idOf(5), "not_installed"]]);
    expect(at.ran()).toEqual([[WEB.id, "install"]]);
  });

  it("選びが変わったときだけ真を返し、やめたコンテナの ID も覚えている", async () => {
    const at = setup([WEB]);
    expect([at.want(WEB.id, true), at.want(WEB.id, true)]).toEqual([true, false]);
    const containerId = (await at.pass())[0]!.container_id!;
    expect(at.want(WEB.id, false)).toBe(true);
    await at.pass();
    expect([at.relay.knows(containerId), at.relay.knows("other-a1b2c3")]).toEqual([true, false]);
    expect(at.relay.choices()).toMatchObject([{ container_id: containerId, shown: false, installed: { docker_container_id: WEB.id, name: "web-dev-1" } }]);
  });

  it("調べた一覧に無いコンテナと、会話のコンテナの ID が選びと違うものは受けない", async () => {
    const at = setup([WEB]);
    at.want(WEB.id, true);
    const [item] = await at.pass();
    expect(at.relay.accept([{ ...item!, docker_container_id: idOf(9) }, { ...item!, container_id: "other-a1b2c3" }, item!])).toEqual([item]);
  });
});

describe("共有文書の置き場（#863）", () => {
  const places = (github_repo: string | null): ProjectDocumentPlace[] => [{ web_origin: "https://nd.example.com", team_id: "team_01890a5d-ac96-774b-bcce-000000000001", project_id: "prj_01890a5d-ac96-774b-bcce-0000000000b1", github_repo, repositories: ["acme/web"] }];
  const documents = (at: ReturnType<typeof setup>) => at.world.ran.filter((r) => r.kind === "documents").map((r) => [r.id, JSON.parse(r.input) as unknown]);
  const shown = async (boxes = [WEB, API]) => {
    const at = setup(boxes);
    at.want(WEB.id, true);
    await at.pass();
    return at;
  };

  it("表示しているコンテナにだけ、作り直さずに置く。変わったときだけ置き直し、使えるプロジェクトが無くなれば空にする", async () => {
    const at = await shown();
    for (const given of [places(null), places("acme/shared"), places("acme/shared"), []]) await at.relay.placeDocuments(new Set(), given);
    expect(documents(at)).toEqual([[WEB.id, places(null)], [WEB.id, places("acme/shared")], [WEB.id, []]]);
  });

  it("今は自分のものでないコンテナと、表示を終了したコンテナには置かない", async () => {
    const at = await shown();
    at.world.owner = 2000;
    await at.relay.placeDocuments(new Set(), places(null));
    at.world.owner = ME;
    at.want(WEB.id, false);
    await at.pass();
    await at.relay.placeDocuments(new Set(), places(null));
    expect(documents(at)).toEqual([]);
    expect(at.world.ran.find((r) => r.kind === "uninstall")!.args.at(-1)).toContain("/usr/local/bin/nd-doc");
  });

  it("置けなければ記録に残し、次に試し直す。作り直したコンテナにも置く", async () => {
    const at = await shown();
    at.world.code = 1;
    await at.relay.placeDocuments(new Set(), places(null));
    expect(at.world.problems).toEqual(["documents_not_placed"]);
    at.world.code = 0;
    await at.relay.placeDocuments(new Set(), places(null));
    at.world.boxes = [{ ...WEB, id: idOf(5) }];
    await at.pass();
    await at.relay.placeDocuments(new Set(), places(null));
    expect(documents(at).map(([id]) => id)).toEqual([WEB.id, WEB.id, idOf(5)]);
  });

  // 現状固定: 構造を変える前の実装の出力をそのまま期待値にした（#3294）
  it("置けなくても、待つ間に新しい置き場を置き始めていれば、その結果に任せて置き直さない", async () => {
    const at = await shown();
    at.world.code = 1;
    const first = at.relay.placeDocuments(new Set(), places(null));
    const second = at.relay.placeDocuments(new Set(), places("acme/shared"));
    await first;
    await second;
    expect(documents(at)).toEqual([[WEB.id, places(null)], [WEB.id, places("acme/shared")]]);
    expect(at.world.problems).toEqual(["documents_not_placed", "documents_not_placed"]);
  });

  it("置いた nd-doc は、開発コンテナの印を付けて nd ランタイムを呼ぶ。使える Node.js が無ければ、hook と違って失敗にする", async () => {
    const at = await shown();
    await at.relay.placeDocuments(new Set(), places("acme/shared"));
    const ran = (kind: string) => at.world.ran.find((r) => r.kind === kind)!;
    // コンテナの中のパスを、一時のディレクトリに置き換えて打つ
    const local = (text: string) => text.replaceAll("/opt/nd-runtime", tmp).replaceAll("/usr/local/bin/nd-doc", join(tmp, "nd-doc"));
    const { args, input } = ran("documents");
    expect(spawnSync("sh", args.slice(args.indexOf("sh") + 1).map(local), { input }).status).toBe(0);
    expect(JSON.parse(await readFile(join(tmp, "nd-doc.json"), "utf8"))).toEqual(places("acme/shared"));
    expect((await stat(join(tmp, "nd-doc"))).mode & 0o777).toBe(0o755);
    const launcher = local(ran("install").args.at(-2)!);
    await writeFile(join(tmp, "nd-runtime.mjs"), "console.log(JSON.stringify(process.argv.slice(2)))");
    await writeFile(join(tmp, "run"), launcher.replace("/usr/bin/node", process.execPath));
    const called = spawnSync(join(tmp, "nd-doc"), ["publish", "a b.html"], { encoding: "utf8" });
    expect([called.status, called.stdout]).toEqual([0, '["nd-doc","--dev","publish","a b.html"]\n']);
    await writeFile(join(tmp, "run"), launcher.replace("/usr/bin/node", "/no-such-node"));
    expect(spawnSync(join(tmp, "nd-doc"), ["list"]).status).toBe(1);
    expect(spawnSync("sh", [join(tmp, "run"), "hook"]).status).toBe(0);
  });
});

describe("コンテナの中で読む役（collect --dev・--user-root）", () => {
  const sink = () => {
    const chunks: Buffer[] = [];
    return { out: new Writable({ write: (chunk: Buffer, _e, done) => (chunks.push(chunk), done()) }), text: () => Buffer.concat(chunks).toString("utf8") };
  };
  const uid = process.getuid!();
  const request = (cursors: object[] = []) => ({ op: "collect", cursors, max_bytes: 1_048_576 });

  it("hook が残した置き場の下の会話ログだけを読む。隣の置き場と、ほかの利用者の名前のディレクトリは読まない", async () => {
    const base = join(tmp, "relay");
    const place = join(base, String(uid), "c1");
    const [projects, outside] = [join(tmp, "home", "projects"), join(tmp, "elsewhere")];
    for (const dir of [join(place, "sessions"), join(place, "projects-links"), join(projects, "-work"), outside, join(base, String(uid + 1))]) await mkdir(dir, { recursive: true });
    await symlink(projects, join(place, "projects-links", "p1"));
    const [log, secret] = [join(projects, "-work", "a.jsonl"), join(outside, "b.jsonl")];
    for (const path of [log, secret]) await writeFile(path, jsonlLine(1));
    await writeFile(join(place, "sessions", "a.json"), JSON.stringify({ session_id: "a", name: "app", role: "organizer", started_at: "2026-01-02T00:00:00.000Z", container_id: "c1", transcript_path: log }));
    const asked: number[] = [];
    const results = new Map<string, string>();
    // 利用者を替えて子で動かす代わりに、同じ処理を先に打っておく
    const body = JSON.stringify(request([log, secret].map((path) => ({ container_id: "c1", path, device: 0, inode: 0, offset: 0 }))));
    const user = sink();
    expect(await collectUserCommand(join(base, String(uid)), Readable.from([body]), user.out)).toBe(0);
    results.set(join(base, String(uid)), user.text());
    const runAs: RunAsUser = (owner, root) => {
      asked.push(owner.uid);
      return results.get(root)!;
    };
    const dev = sink();
    expect(await collectDevCommand(base, Readable.from([body]), dev.out, runAs)).toBe(0);
    const result = JSON.parse(dev.text()) as CollectResult;
    expect(asked).toEqual([uid]);
    expect(result.sessions).toMatchObject([{ container_id: "c1", file: { session_id: "a" } }]);
    expect(result.reads.map((r) => r.path)).toEqual([log]);
  });

  it("答えと文を、その会話の利用者のディレクトリへ置く。後片付けの要求は受けない（#794）", async () => {
    const base = join(tmp, "relay");
    const place = join(base, String(uid), "c1");
    await mkdir(join(place, "messages"), { recursive: true });
    await writeFile(join(place, "messages", "a.idle"), "1");
    const ask = async (body: object) => {
      // 利用者を替えて子で動かす代わりに、同じ処理を先に打っておく
      const user = sink();
      expect(await collectUserCommand(join(base, String(uid)), Readable.from([JSON.stringify(body)]), user.out)).toBe(0);
      const dev = sink();
      expect(await collectDevCommand(base, Readable.from([JSON.stringify(body)]), dev.out, () => user.text())).toBe(0);
      return JSON.parse(dev.text()) as unknown;
    };
    const input_id = "inp_0190a0b0-0000-7000-8000-000000000001";
    expect(await ask({ op: "message", container_id: "c1", session_id: "a", message: { input_id, text: "続けて" } })).toEqual({ op: "message", state: { session_id: "a", phase: "idle", message: input_id, handed: null } });
    expect(JSON.parse(await readFile(join(place, "messages", "a.message"), "utf8"))).toMatchObject({ text: "続けて" });
    expect(await ask(request())).toMatchObject({ messages: [{ container_id: "c1", session_id: "a", phase: "idle", message: input_id }], questions: [] });
    const image = { op: "image", container_id: "c1", session_id: "a", input_id, number: 1, extension: "png", body: Buffer.from("png").toString("base64") };
    expect(await ask(image)).toEqual({ op: "image", path: join(place, "images", input_id, "1.png") });
    // この利用者の置き場に無い会話の画像は書かない
    expect(await ask({ ...image, session_id: "b" })).toEqual({ op: "image", path: null });
    expect(await collectDevCommand(base, Readable.from([JSON.stringify({ op: "sweep", docker_ids: [], now: 0 })]), sink().out, () => "")).toBe(2);
  });
});
