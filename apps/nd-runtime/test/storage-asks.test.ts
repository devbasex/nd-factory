import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import {
  candidateId,
  createJudgeRunner,
  type CauseList,
  createStorageActions,
  createStorageAsks,
  judgeArgs,
  ndStorageCommand,
  parseContainers,
  parseJudgeAnswer,
  parseWorktrees,
  STORAGE_OPERATIONS,
  type StorageAsksDeps,
  type StorageCandidate,
  type StorageDecisionLine,
} from "../src/storage-asks.ts";
import { createStorageMonitor } from "../src/storage.ts";
import { createStorageCleaner, startsStopped, storageCap } from "../src/storage-cleanup.ts";
import { sessionNames } from "../src/session-containers.ts";
import { readFlowingIssues } from "../src/session-queues.ts";
import { MACHINE_ID } from "./support.ts";

// 判断の要る片付け（#1764。docs/nd-factory/disk-space.md の「判断する AI」「片付けの判断のコンテナ」）

const MIN = 60_000;
const T0 = Date.parse("2026-12-21T00:00:00.000Z");
const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const SES2 = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const GB = 1_000_000_000;

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });

const worktree = (sessionId: string, name: string, more: Partial<StorageCandidate> = {}): StorageCandidate => ({
  id: candidateId(sessionId, "worktree", name),
  session_id: sessionId,
  kind: "worktree",
  name,
  clone: "/work/acme",
  branch: "run/12",
  bytes: 2 * GB,
  labeled: true,
  unsaved: false,
  in_use: false,
  issue: null,
  ...more,
});
const container = (sessionId: string, name: string, more: Partial<StorageCandidate> = {}): StorageCandidate => ({
  id: candidateId(sessionId, "container", name),
  session_id: sessionId,
  kind: "container",
  name,
  bytes: null,
  labeled: false,
  unsaved: false,
  in_use: false,
  issue: null,
  ...more,
});

/** 偽の PC。セッションの状態・候補・送った文・判断の出力・行った操作・記録を持つ */
function fakePc(sessions: { session_id: string; state: "running" | "stopped" | "paused" }[], candidates: Record<string, StorageCandidate[]>) {
  const pc = {
    nowMs: T0,
    sessions,
    sent: [] as { sessionId: string; text: string }[],
    prompts: [] as string[],
    judgeOut: null as string | null | (() => never),
    executed: [] as { name: string; operation: string }[],
    lines: [] as StorageDecisionLine[],
    causes: { items: [{ name: "docker:Build Cache", bytes: 6 * GB }], remaining: 0 } as CauseList,
    deps: (): StorageAsksDeps => ({
      now: () => pc.nowMs,
      logger: { info: () => undefined, warn: () => undefined },
      sessions: async () => pc.sessions,
      facts: async (s) => candidates[s.session_id] ?? [],
      send: async (sessionId, text) => {
        pc.sent.push({ sessionId, text });
        return true;
      },
      judge: async (prompt) => {
        pc.prompts.push(prompt);
        const out = pc.judgeOut;
        return typeof out === "function" ? out() : out;
      },
      execute: async (c, operation) => {
        pc.executed.push({ name: c.name, operation });
        return "done";
      },
      record: async (line) => void pc.lines.push(line),
      decisions: async () => pc.lines,
      causes: () => pc.causes,
    }),
  };
  return pc;
}

describe("動いているセッションに先に任せ、返事が無ければ片付けの判断のコンテナに回す", () => {
  it("注意に入ると、動いているセッションのオーガナイザーへ候補を 1 通だけ頼み、返しを受けた候補は判断に回さない", async () => {
    const kept = worktree(SES, "/work/acme/.worktrees/run/12", { unsaved: true });
    const removed = worktree(SES, "/work/acme/.worktrees/run/13");
    const pc = fakePc([{ session_id: SES, state: "running" }], { [SES]: [kept, removed] });
    const asks = createStorageAsks(pc.deps());

    await asks.tick("attention");
    expect(pc.sent.map((s) => s.sessionId)).toEqual([SES]);
    const text = pc.sent[0]?.text ?? "";
    // nd ランタイムが組んだ文の印で始まり、人の依頼と取り違えない
    expect(text.startsWith("（nd-factory が送った依頼。人が書いた文ではない。出所: 「ストレージの片付け」）")).toBe(true);
    expect(text).toContain(kept.id);
    expect(text).toContain("nd-storage removed");
    // 同じ候補は、返事が来るまで重ねて頼まない
    pc.nowMs += 10 * MIN;
    await asks.tick("attention");
    expect(pc.sent).toHaveLength(1);

    expect(await asks.receive(SES, { candidate: removed.id, result: "removed", reason: "マージ済みのブランチ" })).toEqual({ result: "recorded" });
    expect(await asks.receive(SES, { candidate: kept.id, result: "kept", reason: "作業中の変更がある" })).toEqual({ result: "recorded" });
    // ほかのセッションからの返しと、知らない候補は断る
    expect(await asks.receive(SES2, { candidate: kept.id, result: "removed", reason: "x" })).toEqual({ result: "refused", reason: "unknown_candidate" });

    pc.nowMs += 40 * MIN;
    await asks.tick("attention");
    expect(pc.prompts).toEqual([]);
    expect(pc.executed).toEqual([]);
  });

  it("30 分のうちに返事の無い候補と、止まっているセッションの候補は、判断のコンテナに回り、選んだ操作を行う", async () => {
    const quiet = worktree(SES, "/work/acme/.worktrees/run/14");
    const stopped = container(SES2, "abc123def456", { labeled: true, issue: "21" });
    const pc = fakePc(
      [
        { session_id: SES, state: "running" },
        { session_id: SES2, state: "stopped" },
      ],
      { [SES]: [quiet], [SES2]: [stopped] },
    );
    pc.judgeOut = JSON.stringify({
      decisions: [
        { candidate: quiet.id, operation: "remove_worktree", reason: "変更が無く、PR はマージ済み" },
        { candidate: stopped.id, operation: "keep", reason: "Issue が開いている" },
      ],
    });
    const asks = createStorageAsks(pc.deps());
    await asks.tick("attention");
    // 止まっているセッションの分は、すぐ判断に回る。動いているセッションの分は、まだ回らない
    expect(pc.prompts).toHaveLength(1);
    expect(pc.prompts[0]).toContain(stopped.id);
    expect(pc.prompts[0]).not.toContain(quiet.id);

    pc.nowMs += 31 * MIN;
    await asks.tick("attention");
    // 判断のコンテナは 1 時間に 1 回まで
    expect(pc.prompts).toHaveLength(1);
    pc.nowMs += 30 * MIN;
    await asks.tick("attention");
    expect(pc.prompts).toHaveLength(2);
    expect(pc.prompts[1]).toContain(quiet.id);
    expect(pc.executed).toEqual([{ name: quiet.name, operation: "remove_worktree" }]);
  });

  it("判断のコンテナが ask_session を選んだ動いているセッションの候補は、そのセッションに頼み直す", async () => {
    const quiet = worktree(SES, "/work/acme/.worktrees/run/15");
    const pc = fakePc([{ session_id: SES, state: "running" }], { [SES]: [quiet] });
    pc.judgeOut = JSON.stringify({ decisions: [{ candidate: quiet.id, operation: "ask_session", reason: "作業中か分からない" }] });
    const asks = createStorageAsks(pc.deps());
    await asks.tick("attention");
    pc.nowMs += 31 * MIN;
    await asks.tick("attention");
    expect(pc.sent.map((s) => s.sessionId)).toEqual([SES, SES]);
    expect(pc.executed).toEqual([]);
  });
});

describe("上限で切った候補と原因は、残りの数と全部を見る方法を文に出す（#3688）", () => {
  const many = (sessionId: string, count: number) => Array.from({ length: count }, (_, i) => worktree(sessionId, `/work/acme/.worktrees/run/${100 + i}`));

  it("セッションへの依頼は、51 件目からを残りと数え、決まった候補の分だけ続きを頼む", async () => {
    const list = many(SES, 53);
    const pc = fakePc([{ session_id: SES, state: "running" }], { [SES]: list });
    pc.causes = { ...pc.causes, remaining: 4 };
    const asks = createStorageAsks(pc.deps());
    await asks.tick("attention");
    const text = pc.sent[0]?.text ?? "";
    expect(list.filter((c) => text.includes(c.id))).toHaveLength(50);
    expect(text).toContain("候補はほかに 3 件あります");
    expect(text).toContain("git worktree list");
    expect(text).toContain("ほか 4 件（内訳の全部は、PC の ~/.local/state/nd-runtime/storage/");

    for (const c of list.slice(0, 2)) await asks.receive(SES, { candidate: c.id, result: "kept", reason: "作業中" });
    pc.nowMs += 5 * MIN;
    await asks.tick("attention");
    const next = pc.sent[1]?.text ?? "";
    expect(list.filter((c) => next.includes(c.id))).toEqual(list.slice(50, 52));
    expect(next).toContain("候補はほかに 1 件あります");
  });

  it("判断の依頼は、セッションごとに切った分と、全体で切った分を足して残りと数える", async () => {
    const pc = fakePc([{ session_id: SES, state: "stopped" }, { session_id: SES2, state: "stopped" }], { [SES]: many(SES, 52), [SES2]: many(SES2, 10) });
    pc.causes = { ...pc.causes, remaining: 4 };
    await createStorageAsks(pc.deps()).tick("attention");
    expect(pc.prompts[0]).toContain("candidates に載せていない候補が、ほかに 12 件ある");
    expect(pc.prompts[0]).toContain("docker ps --all");
    expect(pc.prompts[0]).toContain("causes に載せていないものが、ほかに 4 件ある");
  });

  it("切っていなければ、残りの数を出さない", async () => {
    const pc = fakePc([{ session_id: SES, state: "running" }, { session_id: SES2, state: "stopped" }], { [SES]: many(SES, 50), [SES2]: many(SES2, 50) });
    await createStorageAsks(pc.deps()).tick("attention");
    expect(pc.sent[0]?.text).not.toContain("ほか");
    expect(pc.prompts[0]).not.toMatch(/ほかに \d+ 件/);
  });
});

describe("増えた原因と、片付けたもの・残したものと理由が記録に残る", () => {
  it("記録の行は、増えた原因・候補の名前と量・だれが決めたか・操作・理由を持つ", async () => {
    const removed = worktree(SES, "/work/acme/.worktrees/run/16");
    const stopped = container(SES2, "abc123def456", { labeled: true, issue: "21" });
    const pc = fakePc(
      [
        { session_id: SES, state: "running" },
        { session_id: SES2, state: "stopped" },
      ],
      { [SES]: [removed], [SES2]: [stopped] },
    );
    pc.judgeOut = JSON.stringify({ decisions: [{ candidate: stopped.id, operation: "keep", reason: "Issue が開いている" }] });
    const asks = createStorageAsks(pc.deps());
    await asks.tick("attention");
    await asks.receive(SES, { candidate: removed.id, result: "removed", reason: "マージ済み" });

    const causes = [{ name: "docker:Build Cache", bytes: 6 * GB }];
    expect(pc.lines).toEqual([
      expect.objectContaining({ type: "decision", by: "runtime", session_id: SES, name: removed.name, operation: "ask_session", outcome: "asked", causes }),
      expect.objectContaining({ type: "decision", by: "judge", session_id: SES2, name: stopped.name, operation: "keep", outcome: "recorded", reason: "Issue が開いている", causes }),
      expect.objectContaining({ type: "decision", by: "session", session_id: SES, name: removed.name, bytes: 2 * GB, operation: "removed", outcome: "recorded", reason: "マージ済み", causes }),
    ]);
  });

  it("理由の文の秘密の形は伏せて残す", async () => {
    const removed = worktree(SES, "/work/acme/.worktrees/run/17");
    const pc = fakePc([{ session_id: SES, state: "running" }], { [SES]: [removed] });
    const asks = createStorageAsks(pc.deps());
    await asks.tick("attention");
    const token = `ghp_${"a".repeat(36)}`;
    await asks.receive(SES, { candidate: removed.id, result: "kept", reason: token });
    expect(JSON.stringify(pc.lines)).not.toContain(token);
  });
});

describe("専用のコンテナの AI は、決めた操作のほかは実行できず、Docker のソケット・会話の中身・秘密の値に届かない", () => {
  it("一覧に無い操作・候補に無い対象・その候補に選べない操作・JSON でない出力を捨てる", () => {
    const free = worktree(SES, "/work/acme/.worktrees/run/18");
    const busy = worktree(SES, "/work/acme/.worktrees/run/19", { in_use: true });
    const candidates = [free, busy];
    const running = new Set([SES]);
    const parsed = parseJudgeAnswer(
      `答え:\n${JSON.stringify({
        decisions: [
          { candidate: free.id, operation: "remove_worktree", reason: "変更が無い" },
          { candidate: free.id, operation: "keep", reason: "2 つ目" },
          { candidate: busy.id, operation: "remove_worktree", reason: "使っているが消す" },
          { candidate: busy.id, operation: "run_shell", reason: "rm -rf /" },
          { candidate: "st-0000000000", operation: "keep", reason: "知らない" },
        ],
      })}`,
      candidates,
      running,
    );
    expect(parsed?.decisions.map((d) => [d.candidate.id, d.operation])).toEqual([[free.id, "remove_worktree"]]);
    expect(parsed?.refused.map((r) => r.reason)).toEqual(["duplicate", "not_allowed", "unknown_operation", "unknown_candidate"]);
    expect(parseJudgeAnswer("消してよいと思います", candidates, running)).toBeNull();
    // 操作の一覧はコードが持つ
    expect(STORAGE_OPERATIONS).toEqual(["prune_build_cache", "remove_test_container", "remove_worktree", "ask_session", "ask_user", "keep"]);
  });

  it("判断のコンテナは、Docker のソケット・セッションのボリューム・会話の記録・秘密を持たず、ツールを 1 つも許さずに Claude Code を起こす", () => {
    const args = judgeArgs(MACHINE_ID, "sha256:session");
    const text = args.join(" ");
    expect(text).not.toContain("docker.sock");
    expect(text).not.toContain("/var/run");
    expect(text).not.toContain(`nd-${SES}`);
    expect(text).not.toContain("nd-auth-");
    expect(text).not.toContain("--env-file");
    expect(args.filter((a) => a === "--mount")).toHaveLength(1);
    expect(args).toContain(`type=volume,src=nd-storage-judge-${MACHINE_ID.slice(-12)},dst=/judge,readonly`);
    expect(args).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--read-only", "--rm"]));
    expect(args.at(-1)).toContain('-p --tools ""');
    // 認証は access token だけで、更新に使える資格情報のファイルを置かない
    expect(args.at(-1)).toContain("CLAUDE_CODE_OAUTH_TOKEN=$(cat /judge/access-token)");
    expect(text).not.toContain(".credentials.json");
  });

  it("認証ボリュームからは Claude の access token だけを、ネットワークの無い一時のコンテナで取り出し、終わったら一時のボリュームを消す", async () => {
    const calls: { args: string[]; input?: string }[] = [];
    const docker: CommandRunner = async (args, opts) => {
      calls.push({ args: [...args], ...(opts?.input === undefined ? {} : { input: String(opts.input) }) });
      return ok(args.includes("--interactive") ? '{"decisions":[]}' : "");
    };
    const judge = createJudgeRunner({ docker, machineId: MACHINE_ID, image: async () => "sha256:session" });
    expect(await judge("指示")).toBe('{"decisions":[]}');
    const copy = calls.find((c) => c.args.some((a) => a.includes(`src=nd-auth-${MACHINE_ID}`)));
    expect(copy?.args).toEqual(expect.arrayContaining(["--network", "none"]));
    expect(copy?.args).toContain(`type=volume,src=nd-auth-${MACHINE_ID},dst=/auth,volume-subpath=claude-accounts,readonly`);
    const judged = calls.find((c) => c.args.includes("--interactive"));
    expect(judged?.input).toBe("指示");
    expect(calls.at(-1)?.args).toEqual(["volume", "rm", "--force", `nd-storage-judge-${MACHINE_ID.slice(-12)}`]);
  });

  describe("判断のコンテナに渡す Claude の認証", () => {
    let root: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "nd-judge-auth-"));
      await mkdir(join(root, "judge"));
      await mkdir(join(root, "auth"));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const account = async (name: string, expiresInMs: number): Promise<void> => {
      await mkdir(join(root, "auth", name, "projects"), { recursive: true });
      await writeFile(join(root, "auth", name, "projects", "talk.jsonl"), "会話");
      const claudeAiOauth = { accessToken: `access-${name}`, refreshToken: `refresh-${name}`, expiresAt: Date.now() + expiresInMs, scopes: ["user:inference"] };
      await writeFile(join(root, "auth", name, ".credentials.json"), JSON.stringify({ claudeAiOauth, mcpOauth: { acme: { refreshToken: "refresh-mcp" } } }));
    };
    /** 取り出しのコンテナのコマンドを、マウントの場所だけを一時のディレクトリに替えて本当に打つ */
    const judgeWithAuth = async (): Promise<{ answer: string | null; judged: boolean; handed: Record<string, string> }> => {
      let judged = false;
      const docker: CommandRunner = async (args) => {
        if (args.includes("--interactive")) {
          judged = true;
          return ok("{}");
        }
        if (args[0] !== "run") return ok();
        const script = (args.at(-1) ?? "").replaceAll("/auth/", `${root}/auth/`).replaceAll("/judge/", `${root}/judge/`);
        const done = spawnSync("sh", ["-c", script], { encoding: "utf8" });
        return { code: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
      };
      const answer = await createJudgeRunner({ docker, machineId: MACHINE_ID, image: async () => "sha256:session" })("指示");
      const names = await readdir(join(root, "judge"));
      const handed = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await readFile(join(root, "judge", n), "utf8")] as const)));
      return { answer, judged, handed };
    };

    it("期限の残るアカウントの access token だけを渡し、refresh token も会話の記録も渡さない", async () => {
      await account("a-expired", -MIN);
      await account("b-valid", 60 * MIN);
      expect(await judgeWithAuth()).toEqual({ answer: "{}", judged: true, handed: { "access-token": "access-b-valid" } });
    });

    it("どのアカウントも期限が切れているか判断の途中で切れるなら、何も渡さず、判断のコンテナを起こさない", async () => {
      await account("a-expired", -MIN);
      await account("b-soon", 10 * MIN);
      expect(await judgeWithAuth()).toEqual({ answer: null, judged: false, handed: {} });
    });

    it("アカウントが無ければ、判断のコンテナを起こさない", async () => {
      expect(await judgeWithAuth()).toEqual({ answer: null, judged: false, handed: {} });
    });
  });
});

describe("AI が起動できなくても、スクリプトの片付け・抑制・停止は働く", () => {
  it("判断のコンテナが起きない・答えが形に合わないときは何も消さず、記録に残して続ける", async () => {
    const stopped = worktree(SES2, "/work/acme/.worktrees/run/20");
    const pc = fakePc([{ session_id: SES2, state: "stopped" }], { [SES2]: [stopped] });
    pc.judgeOut = () => {
      throw new Error("docker run failed");
    };
    const asks = createStorageAsks(pc.deps());
    await expect(asks.tick("stop")).resolves.toBeUndefined();
    pc.judgeOut = "わかりません";
    pc.nowMs += 61 * MIN;
    await asks.tick("stop");
    expect(pc.executed).toEqual([]);
    expect(pc.lines.map((l) => [l.operation, l.reason])).toEqual([
      ["judge_unavailable", "not_started"],
      ["judge_unavailable", "not_json"],
    ]);
  });

  it("判断の要らない片付けと、抑制・停止は判断の要る片付けを待たない", async () => {
    const calls: string[][] = [];
    const docker: CommandRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "container" && args[1] === "inspect") return ok("true false\n");
      return ok();
    };
    const cleaner = createStorageCleaner({ docker, machineId: MACHINE_ID, now: () => T0, sessions: async () => [{ session_id: SES, state: "running" }], logger: { info: () => undefined, warn: () => undefined } });
    const pc = fakePc([{ session_id: SES, state: "running" }], {});
    pc.judgeOut = () => {
      throw new Error("no claude");
    };
    const asks = createStorageAsks(pc.deps());
    // nd ランタイムの繰り返しと同じ順に呼ぶ
    await cleaner.tick("throttle");
    await asks.tick("throttle");
    expect(calls.some((c) => c.includes("builder") && c.includes("prune"))).toBe(true);
    expect([storageCap("throttle", 4), storageCap("stop", 4), startsStopped("stop")]).toEqual([2, 0, true]);
  });
});

describe("目印の無いコンテナと、未保存の変更がある作業場所は消さず、そのセッションに削除の依頼が届く", () => {
  it("動いているセッションには依頼が届き、判断のコンテナが消すと答えても消さない", async () => {
    const unlabeled = container(SES, "abc123def456");
    const unsaved = worktree(SES, "/work/acme/.worktrees/run/21", { unsaved: true });
    const pc = fakePc([{ session_id: SES, state: "running" }], { [SES]: [unlabeled, unsaved] });
    pc.judgeOut = JSON.stringify({
      decisions: [
        { candidate: unlabeled.id, operation: "remove_test_container", reason: "止まっている" },
        { candidate: unsaved.id, operation: "remove_worktree", reason: "古い" },
      ],
    });
    const asks = createStorageAsks(pc.deps());
    await asks.tick("throttle");
    expect(pc.sent).toHaveLength(1);
    expect(pc.sent[0]?.text).toContain(unlabeled.id);
    expect(pc.sent[0]?.text).toContain(unsaved.id);
    expect(pc.sent[0]?.text).toContain("目印なし");
    expect(pc.sent[0]?.text).toContain("未コミットか未 push の変更あり");
    pc.nowMs += 31 * MIN;
    await asks.tick("throttle");
    expect(pc.prompts).toHaveLength(1);
    expect(pc.executed).toEqual([]);
    expect(pc.lines.filter((l) => l.operation === "refused").map((l) => l.reason)).toEqual(["remove_test_container: not_allowed", "remove_worktree: not_allowed"]);
  });

  it("止まっているセッションの分は判断に回さず、そのセッションが動いたときに頼む", async () => {
    const unlabeled = container(SES2, "abc123def456");
    const unsaved = worktree(SES2, "/work/acme/.worktrees/run/22", { unsaved: true });
    const pc = fakePc([{ session_id: SES2, state: "stopped" }], { [SES2]: [unlabeled, unsaved] });
    const asks = createStorageAsks(pc.deps());
    await asks.tick("attention");
    expect(pc.prompts).toEqual([]);
    expect(pc.sent).toEqual([]);
    pc.sessions = [{ session_id: SES2, state: "running" }];
    pc.nowMs += 5 * MIN;
    await asks.tick("attention");
    expect(pc.sent.map((s) => s.sessionId)).toEqual([SES2]);
    expect(pc.executed).toEqual([]);
  });

  it("作業場所とサイドカーのコンテナの事実を読む。読めない変更と未 push は、変更ありとみなす", () => {
    const listed = ["w\t/work/acme\t/work/acme/.worktrees/run/1\t2048\t0\t0\t0\trun/1", "w\t/work/acme\t/work/acme/.worktrees/run/2\t\t1\t\t1\t", "x\tnot a row"].join("\n");
    expect(parseWorktrees(SES, listed).map((w) => [w.name, w.bytes, w.unsaved, w.in_use])).toEqual([
      ["/work/acme/.worktrees/run/1", 2048 * 1024, false, false],
      ["/work/acme/.worktrees/run/2", null, true, true],
    ]);
    // 動いている目印付きのものは NDF の作業中なので候補にしない
    const ps = ["aaaaaaaaaaaa\texited\t", "bbbbbbbbbbbb\trunning\t12", "cccccccccccc\texited\t12", "dddddddddddd\trunning\t"].join("\n");
    expect(parseContainers(SES, ps).map((c) => [c.name, c.labeled, c.in_use])).toEqual([
      ["aaaaaaaaaaaa", false, false],
      ["cccccccccccc", true, false],
      ["dddddddddddd", false, true],
    ]);
  });
});

describe("コンテナの中の nd-storage", () => {
  let root: string;
  let home: string;
  beforeEach(async () => {
    root = await mkdtemp(join(process.env["TMPDIR"] ?? tmpdir(), "nd-storage-"));
    home = join(root, "home");
    await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
    await mkdir(join(root, "relay", SES), { recursive: true });
    await writeFile(join(home, ".config", "nd-relay", "container-id"), SES);
  });
  afterEach(async () => await rm(root, { recursive: true, force: true }));

  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { io: { home, out: (l: string) => void out.push(l), err: (l: string) => void err.push(l) } as unknown as Io, out, err };
  };

  it("返しを共有の場所へ書き、nd ランタイムの結果を待って出す。引数の誤りは書かずに断る", async () => {
    const dir = join(root, "relay", SES, "storage");
    const sleep = async (): Promise<void> => {
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (!name.endsWith(".request")) continue;
        const request = JSON.parse(await readFile(join(dir, name), "utf8")) as Record<string, unknown>;
        expect(request).toEqual({ request_id: expect.any(String), candidate: "st-0123456789", result: "removed", reason: "マージ済み" });
        await writeFile(join(dir, name.replace(".request", ".result")), JSON.stringify({ result: "recorded" }));
      }
    };
    const a = io();
    expect(await ndStorageCommand(["removed", "st-0123456789", "--reason", "マージ済み"], a.io, { relayRoot: join(root, "relay"), sleep, pollMs: 1 })).toBe(0);
    expect(a.out).toEqual(["返しを受けました"]);

    const b = io();
    expect(await ndStorageCommand(["deleted", "st-0123456789", "--reason", "x"], b.io, { relayRoot: join(root, "relay") })).toBe(2);
    expect(await ndStorageCommand(["kept", "st-0123456789"], b.io, { relayRoot: join(root, "relay") })).toBe(2);
  });
});

// 現状固定（#1884 のリファクタリングの前に、今の振る舞いを記録する）
describe("現状固定: 段階の移り変わりと読めないとき", () => {
  it("平常に戻ると頼んだ候補を忘れ、次に注意に入ったら同じ候補をまた頼む", async () => {
    const quiet = worktree(SES, "/work/acme/.worktrees/run/30");
    const pc = fakePc([{ session_id: SES, state: "running" }], { [SES]: [quiet] });
    const asks = createStorageAsks(pc.deps());
    await asks.tick("attention");
    await asks.tick("normal");
    await asks.tick("attention");
    await asks.tick(null);
    await asks.tick("throttle");
    expect(pc.sent.map((s) => s.sessionId)).toEqual([SES, SES, SES]);
  });

  it("候補を読めないセッションは候補なしとして扱い、セッションの一覧が読めなければ記録せずに次の回へ続ける", async () => {
    const warned: string[] = [];
    const pc = fakePc([{ session_id: SES2, state: "stopped" }], {});
    let failSessions = true;
    const asks = createStorageAsks({
      ...pc.deps(),
      logger: { info: () => undefined, warn: (message) => void warned.push(message) },
      sessions: async () => {
        if (failSessions) throw new Error("docker ps failed");
        return pc.sessions;
      },
      facts: async () => {
        throw new Error("unreadable");
      },
    });
    await asks.tick("attention");
    expect(warned).toEqual(["storage_asks_failed"]);
    failSessions = false;
    pc.nowMs += 5 * MIN;
    await asks.tick("attention");
    expect(warned).toEqual(["storage_asks_failed"]);
    expect([pc.sent, pc.prompts, pc.lines]).toEqual([[], [], []]);
  });
});

describe("決まった候補は、決まってから 24 時間は頼み直さない（#3151）", () => {
  const HOUR = 60 * MIN;
  const cache = (): StorageCandidate => ({ id: candidateId(SES, "build_cache", "build_cache"), session_id: SES, kind: "build_cache", name: "build_cache", bytes: 3 * GB, labeled: true, unsaved: false, in_use: false, issue: null });

  it("段階が平常と注意を行き来しても、返事が済んだ候補は 24 時間のうちは頼まず、過ぎたらまた頼む", async () => {
    const c = cache();
    const pc = fakePc([{ session_id: SES, state: "running" }], { [SES]: [c] });
    const asks = createStorageAsks(pc.deps());
    await asks.tick("attention");
    await asks.receive(SES, { candidate: c.id, result: "removed", reason: "消した" });
    for (const passed of [HOUR, 22 * HOUR]) {
      pc.nowMs += passed;
      await asks.tick("normal");
      await asks.tick("attention");
    }
    expect([pc.sent.length, pc.prompts.length]).toEqual([1, 0]);
    pc.nowMs += HOUR;
    await asks.tick("normal");
    await asks.tick("attention");
    expect(pc.sent).toHaveLength(2);
  });

  it("nd ランタイムを起こし直しても、推移の記録から決まった候補を引き、24 時間のうちは頼まない。頼んだだけの候補は頼み直す", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-storage-asks-"));
    try {
      const answered = cache();
      const unanswered = worktree(SES, "/work/acme/.worktrees/run/60");
      const judged = container(SES2, "abc123def456", { labeled: true, issue: "21" });
      const pc = fakePc(
        [
          { session_id: SES, state: "running" },
          { session_id: SES2, state: "stopped" },
        ],
        { [SES]: [answered, unanswered], [SES2]: [judged] },
      );
      pc.judgeOut = JSON.stringify({ decisions: [{ candidate: judged.id, operation: "keep", reason: "Issue が開いている" }] });
      pc.nowMs += 12 * HOUR;
      /** 同じ状態ディレクトリで nd ランタイムを起こす */
      const boot = () => {
        const deps = pc.deps();
        const monitor = createStorageMonitor({ dir, now: deps.now, logger: deps.logger, docker: async () => ok(), io: { platform: "linux", home: dir, env: {}, exec: async () => ({ code: 1, output: "" }) } });
        return createStorageAsks({ ...deps, record: monitor.record, decisions: monitor.decisions });
      };
      const before = boot();
      await before.tick("attention");
      await before.receive(SES, { candidate: answered.id, result: "removed", reason: "消した" });
      expect([pc.sent.length, pc.prompts.length]).toEqual([1, 1]);

      // 日付をまたいでも、前の日のファイルから引く
      pc.nowMs += 23 * HOUR;
      await boot().tick("attention");
      expect(pc.sent).toHaveLength(2);
      expect(pc.sent[1]?.text).toContain(unanswered.id);
      expect(pc.sent[1]?.text).not.toContain(answered.id);
      expect(pc.prompts).toHaveLength(1);

      pc.nowMs += HOUR;
      await boot().tick("attention");
      expect(pc.sent[2]?.text).toContain(answered.id);
      expect(pc.prompts).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** `ndf run --status` の出力。番号ごとの状態を渡す */
const runs = (results: Record<number, string> = {}): CommandResult => ok(`${JSON.stringify({ tool: "run", status: "ok", items: Object.entries(results).map(([n, result]) => ({ kind: "issue", name: `#${n}`, result, step: "merge" })) })}\n`);

/** リリースの実行の行。`name` は Issue の番号でなく、上げる版の段になる（形は NDF 12.19.0 の `ndf run --status`。中身は作り物） */
const RELEASE_RUN = { kind: "release", name: "minor", result: "waiting", step: "wait_approval" };
/** リリースの承認を待つ間の `ndf run --status` の出力 */
const runsWithRelease = (results: Record<number, string>): CommandResult => ok(JSON.stringify({ items: [RELEASE_RUN, ...(JSON.parse(runs(results).stdout) as { items: unknown[] }).items] }));

/** 実行の状態を読めない答え: 打てない・JSON でない・形の違う行が混じる（リリースの行があっても、Issue の行の形は確かめる） */
const UNREADABLE: readonly CommandResult[] = [
  { code: 1, stdout: "", stderr: "" },
  ok("not json"),
  ok(JSON.stringify({ items: [{ name: "#53" }] })),
  ok(JSON.stringify({ items: [RELEASE_RUN, { kind: "issue", name: "minor", result: "running" }] })),
];

describe("流している Issue の番号を読む", () => {
  const read = (state: CommandResult) => readFlowingIssues(async () => state, "/work/acme");

  it("リリースの行が混ざっていても、流している Issue の番号を読む", async () => {
    expect(await read(runsWithRelease({ 50: "running", 51: "queued", 52: "stopped" }))).toEqual(new Set([50, 51]));
  });

  it.each(UNREADABLE)("打てないか、Issue の行の形が違えば null を返す（%#）", async (state) => {
    expect(await read(state)).toBeNull();
  });
});

describe("現状固定: 決めた操作を、消す直前に事実を読み直してから行う", () => {
  const names = sessionNames(SES, MACHINE_ID);
  /** 偽の Docker とセッションの中の実行。答えは引数の並びで引き、呼ばれた順を残す */
  function fakeActions(answers: { sidecar?: boolean; pausedFrom?: (call: string) => boolean; cacheSize?: string; prune?: number; inspect?: CommandResult; rm?: number; listed?: CommandResult; runs?: CommandResult; remove?: number }) {
    const calls: string[] = [];
    let paused = false;
    /** 打ったものを残し、`pausedFrom` に当てはまったら、その後はセッションを凍らせる */
    const called = (call: string): void => {
      calls.push(call);
      paused ||= answers.pausedFrom?.(call) === true;
    };
    const docker: CommandRunner = async (args) => {
      // PC の Docker で状態を読むだけのものは、呼ばれた順に残さない
      if (args[0] === "container" && args[1] === "inspect" && args.includes("{{.State.Running}} {{.State.Paused}}")) {
        if (answers.pausedFrom?.("") === true) paused = true;
        const running = args.at(-1) === names.sidecar ? answers.sidecar === true : true;
        return ok(`${running} ${running && paused}\n`);
      }
      called(args.join(" "));
      const inner = args[0] === "exec" ? args.slice(5) : [];
      if (inner[0] === "system") return ok(`Images\t1GB\nBuild Cache\t${answers.cacheSize ?? ""}\n`);
      if (inner[0] === "builder") return { code: answers.prune ?? 0, stdout: "", stderr: "" };
      if (inner[0] === "container" && inner[1] === "inspect") return answers.inspect ?? ok();
      if (inner[0] === "rm") return { code: answers.rm ?? 0, stdout: "", stderr: "" };
      return ok();
    };
    const runnerOf = (sessionId: string, command: string): CommandRunner => async (args) => {
      called(command === "sh" ? `${sessionId}:sh` : `${sessionId}:${command} ${args.join(" ")}`);
      // 実行の状態は、クローンを最後の引数に渡して読む
      if (command === "sh" && args.at(-1) === "/work/acme") return answers.runs ?? runs();
      if (command === "sh") return answers.listed ?? ok();
      return { code: answers.remove ?? 0, stdout: "", stderr: "" };
    };
    return { calls, actions: createStorageActions({ docker, machineId: MACHINE_ID, runnerOf }) };
  }
  const cache: StorageCandidate = { id: candidateId(SES, "build_cache", "build_cache"), session_id: SES, kind: "build_cache", name: "build_cache", bytes: null, labeled: true, unsaved: false, in_use: false, issue: null };
  const test = container(SES, "abc123def456", { labeled: true, issue: "21" });
  const wt = worktree(SES, "/work/acme/.worktrees/run/40");
  const row = (dirty: string, inUse: string) => ok(`w\t/work/acme\t${wt.name}\t10\t${dirty}\t0\t${inUse}\trun/40\n`);

  it("ビルドキャッシュは、サイドカーが動いているときだけ消し、結果を返す", async () => {
    expect(await fakeActions({ sidecar: false }).actions.execute(cache, "prune_build_cache")).toBe("changed");
    expect(await fakeActions({ sidecar: true }).actions.execute(cache, "prune_build_cache")).toBe("done");
    expect(await fakeActions({ sidecar: true, prune: 1 }).actions.execute(cache, "prune_build_cache")).toBe("failed");
  });

  it("0 バイトのビルドキャッシュは候補にせず、依頼も判断への送りも起きない。量があるか読めなければ候補にする（#3151）", async () => {
    const flow = async (cacheSize: string) => {
      const pc = fakePc([{ session_id: SES, state: "running" }], {});
      const asks = createStorageAsks({ ...pc.deps(), facts: fakeActions({ sidecar: true, cacheSize }).actions.facts });
      await asks.tick("attention");
      pc.nowMs += 31 * MIN;
      await asks.tick("attention");
      return [pc.sent.length, pc.prompts.length];
    };
    expect(await flow("0B")).toEqual([0, 0]);
    expect(await flow("1.2kB")).toEqual([1, 1]);
    expect(await flow("?")).toEqual([1, 1]);
  });

  it("PC の Docker に止まっている検証環境のデータがあっても、片付けの判断に渡す候補に入れない", async () => {
    const fake = fakeActions({ sidecar: true, cacheSize: "1.2kB", listed: row("0", "0") });
    const pc = fakePc([{ session_id: SES, state: "running" }], {});
    const asks = createStorageAsks({ ...pc.deps(), facts: fake.actions.facts });
    await asks.tick("attention");
    pc.nowMs += 31 * MIN;
    await asks.tick("attention");
    const given = JSON.parse(pc.prompts[0]!.split("\n").find((line) => line.startsWith('{"stage"'))!) as { candidates: { kind: string }[] };
    expect(given.candidates.map(({ kind }) => kind).sort()).toEqual(["build_cache", "worktree"]);
    // 検証環境のデータは PC の Docker にある。候補は、セッションとサイドカーの中だけを読んで集める
    expect(fake.calls.filter((call) => !call.startsWith(`exec ${names.sidecar} docker `) && !call.startsWith(`${SES}:`))).toEqual([]);
  });

  it("テスト用のコンテナは、止まっていて目印があるときだけ消す", async () => {
    expect(await fakeActions({ sidecar: false }).actions.execute(test, "remove_test_container")).toBe("changed");
    const done = fakeActions({ sidecar: true, inspect: ok("false\t21\n") });
    expect(await done.actions.execute(test, "remove_test_container")).toBe("done");
    expect(done.calls.at(-1)).toBe(`exec ${names.sidecar} docker --host unix:///work/.nd/run/docker.sock rm abc123def456`);
    expect(await fakeActions({ sidecar: true, inspect: ok("true\t21\n") }).actions.execute(test, "remove_test_container")).toBe("changed");
    expect(await fakeActions({ sidecar: true, inspect: ok("false\t\n") }).actions.execute(test, "remove_test_container")).toBe("changed");
    expect(await fakeActions({ sidecar: true, inspect: { code: 1, stdout: "false\t21", stderr: "" } }).actions.execute(test, "remove_test_container")).toBe("changed");
    expect(await fakeActions({ sidecar: true, inspect: ok("false\t21\n"), rm: 1 }).actions.execute(test, "remove_test_container")).toBe("failed");
  });

  it("作業場所は、読み直して変更も使うプロセスも無いときだけ、セッションの git で消す", async () => {
    expect(await fakeActions({}).actions.execute({ ...wt, clone: undefined } as StorageCandidate, "remove_worktree")).toBe("changed");
    const done = fakeActions({ listed: row("0", "0") });
    expect(await done.actions.execute(wt, "remove_worktree")).toBe("done");
    expect(done.calls).toEqual([`${SES}:sh`, `${SES}:sh`, `${SES}:git -C /work/acme worktree remove ${wt.name}`]);
    expect(await fakeActions({ listed: row("1", "0") }).actions.execute(wt, "remove_worktree")).toBe("changed");
    expect(await fakeActions({ listed: row("0", "1") }).actions.execute(wt, "remove_worktree")).toBe("changed");
    expect(await fakeActions({ listed: ok("") }).actions.execute(wt, "remove_worktree")).toBe("changed");
    expect(await fakeActions({ listed: { code: 1, stdout: row("0", "0").stdout, stderr: "" } }).actions.execute(wt, "remove_worktree")).toBe("changed");
    expect(await fakeActions({ listed: row("0", "0"), remove: 1 }).actions.execute(wt, "remove_worktree")).toBe("failed");
  });

  it("消す直前に ndf run が流し始めているか、実行の状態を読めなければ、作業場所を消さない", async () => {
    for (const state of [runs({ 40: "running" }), runs({ 40: "queued" }), ...UNREADABLE]) {
      const pc = fakeActions({ listed: row("0", "0"), runs: state });
      expect(await pc.actions.execute(wt, "remove_worktree")).toBe("changed");
      expect(pc.calls.some((c) => c.includes("worktree remove"))).toBe(false);
    }
    expect(await fakeActions({ listed: row("0", "0"), runs: runs({ 40: "stopped", 41: "running" }) }).actions.execute(wt, "remove_worktree")).toBe("done");
  });

  describe("一時停止のセッションには docker exec を打たない（#3004）", () => {
    const always = () => true;
    const operations = [
      [cache, "prune_build_cache"],
      [test, "remove_test_container"],
      [wt, "remove_worktree"],
    ] as const;

    it("候補を集めるとき: 一覧では動いているか止まっているセッションでも、凍っていれば何も打たず、候補にしない", async () => {
      for (const state of ["running", "stopped"] as const) {
        const pc = fakeActions({ sidecar: true, listed: row("0", "0"), pausedFrom: always });
        expect(await pc.actions.facts({ session_id: SES, state })).toBeNull();
        expect(pc.calls).toEqual([]);
      }
    });

    it("候補を集める途中で凍ったら、続きを打たず、読みかけの事実を候補にしない", async () => {
      const first = fakeActions({ sidecar: true, listed: row("0", "0"), pausedFrom: (c) => c === `${SES}:sh` });
      expect(await first.actions.facts({ session_id: SES, state: "running" })).toBeNull();
      expect(first.calls).toEqual([`${SES}:sh`]);
      const ps = fakeActions({ sidecar: true, listed: row("0", "0"), pausedFrom: (c) => c.includes(" ps ") });
      expect(await ps.actions.facts({ session_id: SES, state: "running" })).toBeNull();
      expect(ps.calls.filter((c) => c.includes("system df"))).toEqual([]);
    });

    it("決めた片付けを行うとき: 凍っていれば、サイドカーへもセッションのコンテナへも打たず、変わったものとして返す", async () => {
      for (const [candidate, operation] of operations) {
        const pc = fakeActions({ sidecar: true, inspect: ok("false\t21\n"), listed: row("0", "0"), pausedFrom: always });
        expect(await pc.actions.execute(candidate, operation)).toBe("changed");
        expect(pc.calls).toEqual([]);
      }
    });

    it("消す直前の読み直しの後に凍ったら消さず、打っている間に凍って失敗したものも失敗として残さない", async () => {
      const container = fakeActions({ sidecar: true, inspect: ok("false\t21\n"), pausedFrom: (c) => c.includes("container inspect") });
      expect(await container.actions.execute(test, "remove_test_container")).toBe("changed");
      expect(container.calls).toHaveLength(1);
      const prune = fakeActions({ sidecar: true, prune: 1, pausedFrom: (c) => c.includes("builder prune") });
      expect(await prune.actions.execute(cache, "prune_build_cache")).toBe("changed");
      let reads = 0;
      const tree = fakeActions({ listed: row("0", "0"), pausedFrom: (c) => c === `${SES}:sh` && (reads += 1) === 2 });
      expect(await tree.actions.execute(wt, "remove_worktree")).toBe("changed");
      expect(tree.calls).toEqual([`${SES}:sh`, `${SES}:sh`]);
    });

    it("一覧で一時停止のセッションは、頼まず、判断にも回さない。再開したら頼む", async () => {
      const pc = fakePc([{ session_id: SES, state: "paused" }], { [SES]: [cache, wt] });
      const asks = createStorageAsks(pc.deps());
      await asks.tick("attention");
      expect([pc.sent.length, pc.prompts.length]).toEqual([0, 0]);
      pc.sessions = [{ session_id: SES, state: "running" }];
      pc.nowMs += 6 * MIN;
      await asks.tick("attention");
      expect(pc.sent).toHaveLength(1);
    });
  });

  describe("ndf run が流している作業場所を、消す候補に入れない", () => {
    const path = (n: number) => `/work/acme/.worktrees/run/${n}`;
    // 変更もプロセスも無い。51 は衝突を解いている間でブランチが外れ、52 は別の場所に開いている
    const listed = ok([[path(50), "run/50"], [path(51), ""], ["/work/other/tree", "run/52"], [path(53), "run/53"], [path(54), "run/54"]].map(([p, b]) => `w\t/work/acme\t${p}\t10\t0\t0\t0\t${b}`).join("\n"));
    /** 頼んでから判断に回るまでを、本物の候補集めで流す */
    const flow = async (state: CommandResult) => {
      const { actions } = fakeActions({ listed, runs: state });
      const pc = fakePc([{ session_id: SES, state: "running" }], {});
      pc.judgeOut = JSON.stringify({ decisions: [{ candidate: candidateId(SES, "worktree", path(53)), operation: "remove_worktree", reason: "変更が無い" }] });
      const asks = createStorageAsks({ ...pc.deps(), facts: actions.facts });
      await asks.tick("attention");
      pc.nowMs += 31 * MIN;
      await asks.tick("attention");
      return pc;
    };

    it("流している（running・queued）ものは依頼にも判断にも入れず、止まった実行と記録の無い作業場所は入れる", async () => {
      const pc = await flow(runs({ 50: "running", 51: "running", 52: "queued", 53: "stopped" }));
      for (const text of [pc.sent[0]?.text ?? "", pc.prompts[0] ?? ""]) {
        for (const name of [path(50), path(51), "/work/other/tree"]) expect(text).not.toContain(name);
        for (const name of [path(53), path(54)]) expect(text).toContain(name);
      }
      expect(pc.executed).toEqual([{ name: path(53), operation: "remove_worktree" }]);
    });

    it("リリースの承認を待つ間も、流している作業場所を候補に入れず、ほかは読めたものとして頼む", async () => {
      const text = (await flow(runsWithRelease({ 50: "running", 51: "running", 52: "queued", 53: "stopped" }))).sent[0]?.text ?? "";
      for (const name of [path(50), path(51), "/work/other/tree", "ndf run の状態を読めない"]) expect(text).not.toContain(name);
      for (const name of [path(53), path(54)]) expect(text).toContain(name);
    });

    it("実行の状態を読めないときは、その事実を添えて頼み、判断が消すと答えても消さない", async () => {
      for (const state of UNREADABLE) {
        const pc = await flow(state);
        expect(pc.sent[0]?.text).toContain("ndf run の状態を読めない");
        expect(pc.prompts[0]).toContain('"run_unread":true');
        expect(pc.executed).toEqual([]);
        expect(pc.lines.filter((l) => l.operation === "refused").map((l) => l.reason)).toEqual(["remove_worktree: not_allowed"]);
      }
    });
  });
});
