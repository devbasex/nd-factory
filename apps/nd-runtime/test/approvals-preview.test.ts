import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approvalLines, ndApprovalsCommand, originHere, OVERLAP_MARK } from "../src/approvals-preview.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { readSessionApprovals, readSessionApprovalsOr, sessionApprovalDue, type SessionPlace, waitingPlaces } from "../src/session-approvals.ts";

// コンテナの中の `nd-approvals`（#1372）。nd ランタイムがフロントへ送る承認の行と同じ件数・中身を、1 行ずつ出す

const CLONE = "/work/web";
const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const SECRET = `ghp_${"A1b2".repeat(9)}`;

const json = (value: unknown): CommandResult => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const MERGE = { what: "本番へマージするか", head: "a".repeat(40), summary: "絞り込みを足す" };
// 中身は作り物。`ndf run --status` と `ndf supervisor --status` の行、`ndf ask list` の質問と検証依頼
const RUN = { name: "#7", result: "waiting", step: "approve_merge", reason: null, pr: 31, usd: 0, updated_at: "2026-12-19T00:00:00+00:00", approval: MERGE };
const PLAN = { kind: "issue", name: "#8", repo: CLONE, result: "asking", reason: "閉じてよいか", title: "古い" };
const PLAN_SAME = { kind: "issue", name: "#7", repo: CLONE, result: "asking", reason: `${SECRET} を消してよいか`, title: "絞り込み" };
const ASK = { version: 1, id: "0123456789abcdef0123456789abcdef", source: "ndf-ask:environment", question: "有料の検証環境を足すか", blocked: "e2e の場所が決まらない", findings: ["環境は 1 つ（src/env.ts:10）"], evidence: [{ kind: "file", ref: "src/env.ts:10", excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false }], options: [{ label: "足す", changes: "費用が増える", compare: { 費用: "増える" } }, { label: "足さない", changes: "待つ", compare: { 費用: "変わらない" } }], recommendation: { option: "足さない", reason: "待ちは 1 日" }, repo: CLONE, reversible: "後から足せる", session: null, asked_at: "2026-12-19T09:00:00+09:00", state: "waiting", answer: null, retracted: null, delivered_at: null };
const VERIFY = { version: 1, id: "fedcba9876543210fedcba9876543210", kind: "verification", source: "ndf-ask:verification", request: { title: "画面で絞り込めること", target: { ref: "#6479", title: "絞り込み", version: "1.2.0" }, purpose: "済むと #6479 を閉じられる", why_you: "本物の画面が要る", cost: "約 5 分", preparation: "なし", steps: [{ open: "一覧", do: "絞り込む", expect: "1 行になる" }], rollback: "なし" }, repo: CLONE, session: null, asked_at: "2026-12-19T09:00:00+09:00", state: "waiting" };

/** コンテナの中の偽のコマンド。`ndf run --status`・`ndf supervisor --status`・`ndf ask list` に、渡した行を返す */
function inContainer({ runs = [] as unknown[], plans = [] as unknown[], asks = [] as unknown[], planVersion = 1 as unknown } = {}): SessionPlace["run"] {
  const ndf: CommandRunner = async (args) => {
    if (args[0] === "--version") return { code: 0, stdout: "ndf 12.4.14\n", stderr: "" };
    if (args.includes("ask")) return json({ status: "ok", items: asks, metrics: { ask_version: 1 } });
    if (args.includes("--status")) return json({ items: args.includes("supervisor") ? plans : runs, metrics: { status_version: args.includes("supervisor") ? planVersion : 1 } });
    return json({ status: "ok", items: [], metrics: {} });
  };
  return (command) => (command === "git" ? async () => ({ code: 0, stdout: "git@github.com:acme/web.git\n", stderr: "" }) : command === "sh" ? async () => ({ code: 0, stdout: "web", stderr: "" }) : ndf);
}

const UNKNOWN_INTAKE = "受付は確かめられません";

function fakeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io, out, err };
}

const run = async (place: SessionPlace["run"], args: string[] = []) => {
  const { io, out, err } = fakeIo();
  return { code: await ndApprovalsCommand(args, io, place), out, err };
};

describe("nd-approvals", () => {
  it("nd ランタイムが送る承認の行と同じ件数・同じ digest を、種類・Issue ごとに 1 行ずつ出す", async () => {
    const place = inContainer({ runs: [RUN], plans: [PLAN], asks: [ASK, VERIFY] });
    const sent = (await readSessionApprovals([{ container_id: SESSION, run: place }])).flatMap(({ approvals }) => approvals);
    const { code, out } = await run(place);
    expect(code).toBe(0);
    const rows = out.slice(0, -1).map((line) => line.split("\t"));
    // 出した者は、`ndf run` がワーカー、計画がレフェリー、会話の分からない質問と検証依頼がワーカー（#1385）
    expect(rows.map(([kind, issuer, repository, issue, , digest]) => [kind, issuer, repository, issue, digest])).toEqual([
      ["ndf run", "ワーカー", "acme/web", "#7", sent[0]?.digest],
      ["計画", "レフェリー", "acme/web", "#8", sent[1]?.digest],
      ["質問", "ワーカー", "acme/web", "-", sent[2]?.digest],
      ["検証依頼", "ワーカー", "acme/web", "#6479", sent[3]?.digest],
    ]);
    expect(rows).toHaveLength(sent.length);
    expect(out.at(-1)).toBe("承認の行: 4 行（重なり: 0 行）");
  });

  it("nd ランタイムが送るのと同じ要約値で、元の依頼の資料を引く。もう待っていないか読めなければ null（#3905）", async () => {
    const place = inContainer({ runs: [RUN], asks: [ASK] });
    const sent = (await readSessionApprovals([{ container_id: SESSION, run: place }])).flatMap(({ approvals }) => approvals).find(({ material }) => material.ask !== undefined);
    const origin = await originHere(place, sent?.digest ?? "");
    expect(origin?.repository).toBe("acme/web");
    expect(origin?.material.ask?.evidence).toEqual(sent?.material.ask?.evidence);
    expect(origin?.material.ask?.evidence).not.toHaveLength(0);
    expect(await originHere(place, "0".repeat(64))).toBeNull();
    expect(await originHere(() => async () => Promise.reject(new Error("無い")), sent?.digest ?? "")).toBeNull();
  });

  it("同じ Issue に 2 行あれば、どちらにも重なりの印を付ける", async () => {
    const places = await readSessionApprovals([{ container_id: SESSION, run: inContainer({ plans: [PLAN, PLAN_SAME, { ...PLAN_SAME, reason: "別の問い" }] }) }]);
    const lines = approvalLines(places);
    expect(lines.filter((line) => line.startsWith(OVERLAP_MARK)).map((line) => line.split("\t")[3])).toEqual(["#7", "#7"]);
    expect(lines.filter((line) => !line.startsWith(OVERLAP_MARK) && line.includes("\t")).map((line) => line.split("\t")[3])).toEqual(["#8"]);
    expect(lines.at(-1)).toBe("承認の行: 3 行（重なり: 2 行）");
  });

  it("そのコンテナの人が話す会話が出した質問は、オーガナイザーが出したものとして出す（#1385）", async () => {
    const places = await readSessionApprovals([{ container_id: SESSION, run: inContainer({ asks: [{ ...ASK, session: "organizer-1" }, { ...VERIFY, session: "worker-claude" }] }) }]);
    const lines = approvalLines(places, new Map([["organizer-1", "organizer"]]));
    expect(lines.slice(0, -1).map((line) => line.split("\t").slice(0, 2))).toEqual([
      ["質問", "オーガナイザー"],
      ["検証依頼", "ワーカー"],
    ]);
  });

  describe("PR の CI か先頭の違いでフロントに出ていない依頼（#3671）", () => {
    const counts = (all: Record<string, number>) => Object.entries(all).map(([state, count]) => ({ state, count }));
    /** 承認のチェックが待ちの PR。checks は、ほかのチェックの状態ごとの件数 */
    const pull = (state: string, checks: Record<string, number>, headRefOid = MERGE.head) => {
      const totalCount = 1 + Object.values(checks).reduce((sum, count) => sum + count, 0);
      const contexts = { totalCount, checkRunCountsByState: counts(checks), statusContextCountsByState: counts({ PENDING: 1 }) };
      return json({ data: { repository: { pullRequest: { headRefOid, commits: { nodes: [{ commit: { status: { context: { state: "PENDING" } }, statusCheckRollup: { state, contexts } } }] } } } } });
    };
    const noteOf = async (answer: CommandResult) => {
      const asked: string[][] = [];
      const base = inContainer({ runs: [RUN], plans: [PLAN] });
      const gh: CommandRunner = async (args) => {
        asked.push([...args]);
        return answer;
      };
      const { code, out } = await run((command) => (command === "gh" ? gh : base(command)));
      expect(code).toBe(0);
      // PR を持たない計画の行（#8）は、GitHub に聞かず、何も足さない
      expect(asked).toHaveLength(1);
      expect(asked[0]).toEqual(expect.arrayContaining(["owner=acme", "name=web", "number=31"]));
      expect(out[1]?.split("\t").slice(7)).toEqual([UNKNOWN_INTAKE]);
      const added = out[0]?.split("\t").slice(7) ?? [];
      expect(added.at(-1)).toBe(UNKNOWN_INTAKE);
      return added.slice(0, -1);
    };

    it.each([
      ["チェックが動いている", pull("PENDING", { SUCCESS: 18, IN_PROGRESS: 1 }), "フロントに出ていない: PR の CI が終わっていない"],
      ["チェックが落ちた", pull("FAILURE", { SUCCESS: 18, FAILURE: 1 }), "フロントに出ていない: PR の CI が落ちている"],
      ["承認のチェックのほかに無い", pull("PENDING", {}), "フロントに出ていない: PR に CI のチェックが無い"],
      ["先頭が進んだ", pull("PENDING", { SUCCESS: 18 }, "b".repeat(40)), "フロントに出ていない: PR の先頭が、承認資料の先頭と違う"],
      ["gh で読めない", { code: 1, stdout: "", stderr: "HTTP 401" }, "フロントに出ているか確かめられない: PR を読めない"],
    ])("理由を受付の前に出す: %s", async (_name, answer, note) => {
      expect(await noteOf(answer)).toEqual([note]);
    });

    it("承認のチェックだけが待ちなら、フロントに出ているので何も足さない", async () => {
      expect(await noteOf(pull("PENDING", { SUCCESS: 18, SKIPPED: 2 }))).toEqual([]);
    });
  });

  describe("受付の結果のファイル（#3614）", () => {
    let home: string;
    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), "nd-approvals-status-"));
      await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
      await writeFile(join(home, ".config", "nd-relay", "container-id"), SESSION);
      await mkdir(join(home, "relay", SESSION), { recursive: true });
    });
    afterEach(async () => {
      await rm(home, { recursive: true, force: true });
    });
    /** ファイルの中身（要約値から作る。null は置かない）ごとの、1 行目の列 */
    const fieldsWith = async (fileOf: (digest: string) => string | null): Promise<string[]> => {
      const place = inContainer({ plans: [PLAN] });
      const [sent] = await readSessionApprovals([{ container_id: SESSION, run: place }]);
      const digest = sent?.approvals[0]?.digest ?? "";
      const text = fileOf(digest);
      if (text !== null) await writeFile(join(home, "relay", SESSION, "approvals-status.json"), text);
      const { io, out } = fakeIo();
      expect(await ndApprovalsCommand([], { ...io, home }, place, join(home, "relay"))).toBe(0);
      const fields = out[0]?.split("\t") ?? [];
      // 今ある列の順は変わらない
      expect(fields.slice(0, 6)).toEqual(["計画", "レフェリー", "acme/web", "#8", expect.any(String), digest]);
      expect(fields).toHaveLength(8);
      return fields;
    };
    const entry = (digest: string, over: object) => JSON.stringify([{ digest, status: "accepted", reason: null, next: null, ...over }]);

    it.each([
      ["受けられた", {}, "受付済み"],
      ["まだ送っていない", { status: "pending" }, "送る前"],
      ["断られた", { status: "refused", reason: "not_found", next: "none" }, "断られました: サーバーに、このセッションの記録がありません。次にすること: できることはありません"],
      ["待たせている", { status: "held", reason: "repository_unregistered", next: "register" }, "待たせています: リポジトリが未登録です。持ち主が登録すると続きます"],
    ])("行の末尾に、受付の結果を出す: %s", async (_name, over, expected) => {
      expect((await fieldsWith((digest) => entry(digest, over))).at(-1)).toBe(expected);
    });

    it.each([
      ["無い", () => null],
      ["JSON でない", () => "{"],
      ["知らない結果", (digest: string) => entry(digest, { status: "new_status" })],
      ["その承認が載っていない", () => entry("0".repeat(64), {})],
    ])("ファイルで確かめられなければ、そう出す: %s", async (_name, fileOf) => {
      expect((await fieldsWith(fileOf)).at(-1)).toBe(UNKNOWN_INTAKE);
    });
  });

  it("秘密の形の値（token など）は出さない", async () => {
    const { out } = await run(inContainer({ plans: [PLAN_SAME] }));
    expect(out.join("\n")).not.toContain(SECRET);
    expect(out.join("\n")).toContain("[redacted]");
  });

  it("計画の形の版を知らなければ、0 行と言わず、読めないことと更新が要ることを出して 1 で終わる（#1608）", async () => {
    const { code, out, err } = await run(inContainer({ runs: [RUN], plans: [PLAN], planVersion: 3 }));
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("0 行とは限りません");
    expect(err.join("\n")).toContain("NDF か nd ランタイムを更新してください");
  });

  it("計画の形の版を知らなければ、そのコンテナを送る待ちに載せず（サーバーは前の依頼を保つ）、版を読めないと添える（#1608）", async () => {
    const read = await readSessionApprovalsOr([{ container_id: SESSION, run: inContainer({ runs: [RUN], plans: [PLAN], planVersion: 3 }) }]);
    expect(waitingPlaces(read.places)).toEqual([]);
    expect(read.unread).toEqual([{ container_id: SESSION, reason: "version" }]);
  });

  it("計画の形の版 2 からも、計画の行を出す（#1608）", async () => {
    const { code, out } = await run(inContainer({ plans: [PLAN], planVersion: 2 }));
    expect(code).toBe(0);
    expect(out.at(-1)).toBe("承認の行: 1 行（重なり: 0 行）");
  });

  it("コンテナの中のクローンを読めなければ、0 行と取り違えないよう 1 で終わる", async () => {
    const place: SessionPlace["run"] = (command) => (command === "sh" ? async () => ({ code: 0, stdout: "", stderr: "" }) : inContainer()(command));
    const { code, out, err } = await run(place);
    expect([code, out, err.length]).toEqual([1, [], 1]);
  });
});

describe("閉じた Issue の質問（#1447）", () => {
  // 質問の Issue は、ndf supervisor が decide: から出した質問は decide.issue、オーガナイザーの受け付けの質問は intake.issue、検証依頼は対象の Issue
  const DECIDE = { ...ASK, id: "11111111111111111111111111111111", question: "どちらの案で作るか", decide: { issue: 40, condition: "decide: 案を選ぶ" } };
  const INTAKE = { ...ASK, id: "22222222222222222222222222222222", question: "環境を足すか", intake: { state: "held", issue: 41, gate: false } };

  /** Issue の状態（番号 → gh の出力。null は読めない）を返す偽の gh と、取り下げた質問の ID を控える偽の ndf */
  function withIssues(states: Record<number, "OPEN" | "CLOSED" | null>, asks: unknown[]) {
    const retracted: string[] = [];
    const ghCalls: string[] = [];
    const base = inContainer({ asks });
    const place: SessionPlace["run"] = (command) => {
      if (command === "gh")
        return async (args, opts) => {
          const issue = Number(args[2]);
          ghCalls.push(`${opts?.cwd ?? ""}#${issue}`);
          const state = states[issue];
          return state == null ? { code: 1, stdout: "", stderr: "API rate limit exceeded" } : { code: 0, stdout: `${state}\n`, stderr: "" };
        };
      if (command === "ndf")
        return async (args, opts) => {
          if (args.includes("retract")) {
            retracted.push(`${String(args[3])} ${String(args[4])}`);
            return json({ status: "ok", items: [], metrics: {} });
          }
          return await base(command)(args, opts);
        };
      return base(command);
    };
    return { place, retracted, ghCalls };
  }
  const questionIds = (places: Awaited<ReturnType<typeof readSessionApprovals>>) => places.flatMap(({ approvals }) => approvals.map(({ material }) => material.ask?.question_id ?? material.verify?.question_id));

  it("閉じた Issue の質問と検証依頼は ndf ask retract で取り下げ、捌く者にも人にも送らない", async () => {
    const { place, retracted } = withIssues({ 40: "CLOSED", 41: "OPEN", 6479: "CLOSED" }, [DECIDE, INTAKE, VERIFY]);
    const places = await readSessionApprovals([{ container_id: SESSION, run: place }]);
    expect(questionIds(places)).toEqual([INTAKE.id]);
    expect(retracted).toEqual([`${DECIDE.id} --reason=対象の Issue が閉じた`, `${VERIFY.id} --reason=対象の Issue が閉じた`]);
  });

  it("開いている Issue・状態を読めなかった Issue・Issue を持たない質問は、今までどおり送る", async () => {
    const { place, retracted, ghCalls } = withIssues({ 40: "OPEN", 6479: null }, [DECIDE, INTAKE, VERIFY, ASK]);
    const places = await readSessionApprovals([{ container_id: SESSION, run: place }]);
    expect(questionIds(places)).toEqual([DECIDE.id, INTAKE.id, VERIFY.id, ASK.id]);
    expect(retracted).toEqual([]);
    // 状態は質問を出したリポジトリのクローンの中で読む
    expect(ghCalls).toContain(`${CLONE}#40`);
  });

  it("開いていると読めた Issue は、間を空けるまで読み直さない（GitHub の呼び出しの上限を使い切らない）", async () => {
    const { place, ghCalls } = withIssues({ 40: "OPEN" }, [DECIDE]);
    const open = new Map<string, number>();
    const at = Date.parse("2026-12-19T00:00:00Z");
    await readSessionApprovals([{ container_id: SESSION, run: place }], undefined, open, at);
    await readSessionApprovals([{ container_id: SESSION, run: place }], undefined, open, at + 60_000);
    expect(ghCalls).toHaveLength(1);
    await readSessionApprovals([{ container_id: SESSION, run: place }], undefined, open, at + 5 * 60_000);
    expect(ghCalls).toHaveLength(2);
  });
});

describe("承認に付けるチケットの管理先（#2359）", () => {
  const REDMINE = JSON.stringify({ issues: { primary: "redmine", redmine: { url: "https://redmine.example.com/r" } } });
  const TRACKER = { kind: "redmine", url: "https://redmine.example.com/r" };
  const TOOLS = "/work/tools";
  /** 主リポジトリと、サブリポジトリ（TOOLS）のクローンがあるコンテナ。projects はクローンごとの `.ndf/project.json` で、null なら打てない */
  const withProjects = (projects: Record<string, string | null>): SessionPlace["run"] => {
    const inner = inContainer({ runs: [RUN], asks: [{ ...ASK, repo: TOOLS }] });
    const sh: CommandRunner = async (args) => {
      const project = args.length > 2 ? projects[args.at(-1)!] : "web";
      return project == null ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: project, stderr: "" };
    };
    const git: CommandRunner = async (_args, options) => ({ code: 0, stdout: `git@github.com:acme/${options?.cwd === TOOLS ? "tools" : "web"}.git\n`, stderr: "" });
    return (command) => (command === "sh" ? sh : command === "git" ? git : inner(command));
  };
  const read = (projects: Record<string, string | null>) => readSessionApprovalsOr([{ container_id: SESSION, run: withProjects(projects) }]);

  it("依頼のリポジトリごとに読んで送る。GitHub のリポジトリの依頼には付けない", async () => {
    const { places } = await read({ [CLONE]: REDMINE, [TOOLS]: "" });
    expect(places[0]?.approvals.map(({ repository, tracker }) => [repository, tracker])).toEqual([["acme/web", TRACKER], ["acme/tools", undefined]]);
    const requests = places[0]!.approvals.map(({ digest }) => sessionApprovalDue([{ container_id: SESSION, digest }], places));
    expect(requests.map((request) => request?.tracker)).toEqual([TRACKER, undefined]);
    expect(requests[1]).not.toHaveProperty("tracker");
    const swapped = await read({ [CLONE]: "", [TOOLS]: REDMINE });
    expect(swapped.places[0]?.approvals.map(({ tracker }) => tracker)).toEqual([undefined, TRACKER]);
  });

  it("主リポジトリの設定を読むコマンドを打てなければ、GitHub と取り違えず、そのコンテナを読めなかったものにする", async () => {
    expect(await read({ [CLONE]: null, [TOOLS]: "" })).toEqual({ places: [], unread: [{ container_id: SESSION, reason: "failed" }], unreadClones: [] });
  });
});
