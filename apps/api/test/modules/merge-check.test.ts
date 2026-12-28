import { generateKeyPairSync } from "node:crypto";
import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import type { ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { MERGE_CHECK_WAIT_MS, syncMergeCheck } from "../../src/modules/decisions/merge-check.ts";
import { type CommitStatus, createGithubApp, type GithubApp, MERGE_CHECK_CONTEXT } from "../../src/modules/projects/github-app.ts";
import { delegation, human, OWNER, PRJ, SES, T0, world } from "./world.ts";

// 承認のないマージを GitHub で止める（#258）。PR の先頭に付く承認のチェックを、依頼を作るところから人の承認と答えの受け渡しまで、
// 本物のハンドラーとマシン側の部品を偽の表と偽の GitHub の上で動かして確かめる

const DIGEST = "a".repeat(64);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const PUSHED = "fedcba9876543210fedcba9876543210fedcba98";
const MERGE: ApprovalMaterial = { summary: null, design_review: null, diff: null, merge: { pulls: ["#80"], head: HEAD.slice(0, 8), into: "main", deploys_checked: [], risks: [], reask: null }, unknown_fields: [], truncated: [] };

type Posted = { readonly repository: string; readonly sha: string } & CommitStatus;

type FakeOptions = { refused?: boolean; pull?: null | "unreadable" };

// PR の先頭を変えられ、付いたチェックを残す偽の GitHub。refused なら App にチェックを付ける権限が無く、pull を渡すと PR を読めない
function fakeGithub(options: FakeOptions = {}) {
  const pull = { head: HEAD };
  const posted: Posted[] = [];
  const github = {
    pullRequest: async () => (options.pull === undefined ? { head_sha: pull.head, changed_files: 1, changed_lines: 1, ci: "success" as const } : options.pull),
    pullTitles: async () => new Map(),
    commitStatus: async (_installation: number, repository: string, sha: string, status: CommitStatus) => {
      if (options.refused === true) return "refused" as const;
      posted.push({ repository, sha, ...status });
      return "set" as const;
    },
  } as unknown as GithubApp;
  // 先頭のコミットに今付いているチェック（GitHub は同じ名前の最後の状態を使う）
  const checkOn = (sha: string) => posted.filter((p) => p.sha === sha).at(-1)?.state ?? null;
  return { github, pull, posted, checkOn };
}

const requestOf = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ container_id: SES, repository: "acme/web", issue: 12, pr: 80, step: "approve_merge", what: "本番へのマージ", digest: DIGEST, material: MERGE, ...over });

async function waitingMerge(options: FakeOptions = {}, over: Partial<ApprovalRequest> = {}) {
  const fake = fakeGithub(options);
  const w = world({ github: fake.github });
  w.session();
  expect(await w.requestApproval(requestOf(over))).toBe("recorded");
  const [row] = (await w.read(human(OWNER), "approvals.list", { state: "waiting" })).items;
  const answer = (principal = human(OWNER)) => w.call(principal, "approvals.answer", { approval_id: row?.["approval_id"], version: row?.["version"], material_digest: DIGEST, answer: "approved" });
  return { ...fake, w, answer };
}

describe("承認の要る PR は、人がフロントで承認するまでチェックが成功にならない", () => {
  it("本番へのマージの承認を待ち始めると、PR の先頭のチェックを待ちにする", async () => {
    const { posted, checkOn } = await waitingMerge();
    expect(checkOn(HEAD)).toBe("pending");
    expect(posted).toEqual([expect.objectContaining({ repository: "acme/Web", sha: HEAD, state: "pending" })]);
  });

  it("委任からは承認できず、チェックは待ちのままである", async () => {
    const { w, answer, checkOn } = await waitingMerge();
    expect(await answer(delegation(OWNER))).toMatchObject({ status: 403 });
    expect(await w.answers()).toEqual([]);
    expect(checkOn(HEAD)).toBe("pending");
  });

  it("人の承認なしに実行が進んで待ちが解けても、チェックは待ちのままである", async () => {
    const { w, checkOn } = await waitingMerge();
    // 工程の中の AI が `ndf run --approve` を直に打つと、待っている承認の一覧から消える
    await w.waits([{ container_id: SES, repository: "acme/web", digests: [] }]);
    expect(checkOn(HEAD)).toBe("pending");
    expect(await syncMergeCheck(fakeGithub().github, w.db, PRJ, "acme/web", 80)).toMatchObject({ state: "pending", reason: "waiting" });
  });

  it("人がフロントで承認すると、答えをマシンへ渡す前に、承認した先頭のチェックを成功にする", async () => {
    const { w, answer, checkOn } = await waitingMerge();
    expect(await answer()).toMatchObject({ ok: true });
    expect(checkOn(HEAD)).toBe("pending");
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "approval", word: "approved" })]);
    expect(checkOn(HEAD)).toBe("success");
  });

  it("却下では、チェックを成功にしない", async () => {
    const { w, checkOn } = await waitingMerge();
    const [row] = (await w.read(human(OWNER), "approvals.list", { state: "waiting" })).items;
    expect(await w.call(human(OWNER), "approvals.answer", { approval_id: row?.["approval_id"], version: row?.["version"], material_digest: DIGEST, answer: "request_changes", reason: "直して" })).toMatchObject({ ok: true });
    await w.answers();
    expect(checkOn(HEAD)).toBe("pending");
  });

  it("資料が先頭を持たない承認は、どの中身を承認したかが分からないので成功にしない", async () => {
    const { w, answer, checkOn } = await waitingMerge({}, { material: { ...MERGE, merge: { ...MERGE.merge!, head: null } } });
    expect(await answer()).toMatchObject({ ok: true });
    await w.answers();
    expect(checkOn(HEAD)).toBe("pending");
  });

  it("App にチェックを付ける権限が無くても、依頼と答えの流れは止めない", async () => {
    const { w, answer, posted } = await waitingMerge({ refused: true });
    expect(await answer()).toMatchObject({ ok: true });
    expect(await w.answers()).toEqual([expect.objectContaining({ word: "approved" })]);
    expect(posted).toEqual([]);
  });
});

describe("チェックを付けられないときは、理由の名前を警告に残し、依頼と答えの流れは止めない", () => {
  // 登録が無い場合は、セッションのリポジトリ（登録が無くても依頼を出せる）を、プロジェクトに無い名前にする
  it.each([
    { name: "リポジトリの登録が無い", options: {}, repository: "acme/unregistered", error: "MergeCheckUnregisteredError" },
    { name: "PR が無い", options: { pull: null }, repository: "acme/web", error: "MergeCheckPullUnreadableError" },
    { name: "PR を App から読めない", options: { pull: "unreadable" as const }, repository: "acme/web", error: "MergeCheckPullUnreadableError" },
    { name: "GitHub が断った", options: { refused: true }, repository: "acme/web", error: "MergeCheckRefusedError" },
  ])("$name", async ({ options, repository, error }) => {
    const lines: string[] = [];
    const { github, posted } = fakeGithub(options);
    const w = world({ github, logSink: (line) => lines.push(line) });
    w.session({ repository });
    const warnings = () => lines.splice(0).map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["level"] === "warn");
    const warned = { level: "warn", msg: "承認のチェックを付けられない", request_id: "req-1", fn: "test", endpoint: "user", time: expect.anything(), approval_id: expect.any(String), error };

    expect(await w.requestApproval(requestOf({ repository }))).toBe("recorded");
    // 項目を全部照らし、URL・token・応答の本文が混ざらないことも見る
    expect(warnings()).toEqual([warned]);
    expect(await w.requestApproval(requestOf({ repository }))).toBe("recorded");
    expect(warnings()).toEqual([warned]);

    const [row] = (await w.read(human(OWNER), "approvals.list", { state: "waiting" })).items;
    expect(await w.call(human(OWNER), "approvals.answer", { approval_id: row?.["approval_id"], version: row?.["version"], material_digest: DIGEST, answer: "approved" })).toMatchObject({ ok: true });
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "approval", word: "approved" })]);
    expect(warnings()).toEqual([warned]);
    expect(posted).toEqual([]);
  });
});

describe("GitHub か秘密の器が使えなくても、依頼は作られ、人の答えはマシンへ渡る（#3158）", () => {
  const outage = (github: GithubApp) => {
    const lines: string[] = [];
    const w = world({ github, logSink: (line) => lines.push(line) });
    w.session();
    const errors = () => lines.splice(0).map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "承認のチェックを付けられない").map((line) => line["error"]);
    const approve = async () => {
      for (const row of (await w.read(human(OWNER), "approvals.list", { state: "waiting" })).items) {
        const detail = (await w.read(human(OWNER), "approvals.get", { approval_id: row["approval_id"] })).item;
        expect(await w.call(human(OWNER), "approvals.answer", { approval_id: row["approval_id"], version: row["version"], material_digest: detail?.["material_digest"], answer: "approved" })).toMatchObject({ ok: true });
      }
    };
    return { w, errors, approve };
  };
  const failing = (name: string) => async () => {
    throw Object.assign(new Error("boom"), { name });
  };
  // 秘密の器を読めない、本物の部品
  const unreadableKey = createGithubApp({ appId: "77", clientId: "acme-client", slug: "acme-app", clientSecretId: "secret", privateKeyId: "key" }, failing("AccessDeniedException"), { clock: createClock(() => T0), log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}) });

  it.each([
    { name: "GitHub に届かない", github: { ...fakeGithub().github, pullRequest: failing("NetworkError") } as GithubApp, error: "NetworkError" },
    { name: "秘密鍵を読めない", github: unreadableKey, error: "AccessDeniedException" },
  ])("$name", async ({ github, error }) => {
    const { w, errors, approve } = outage(github);
    expect(await w.requestApproval(requestOf())).toBe("recorded");
    expect(errors()).toEqual([error]);
    await approve();
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "approval", word: "approved" })]);
    expect(errors()).toEqual([error]);
  });

  it("応答が返らないときは、答えが 2 件あっても 1 件分の上限で切り上げ、関数の時間切れの前に渡す", async () => {
    const { github } = fakeGithub();
    // 人の操作（一覧と答え）の間だけは応答し、マシンの要求の間は応答しない
    const hanging = { machine: true };
    const { w, errors, approve } = outage({ ...github, pullRequest: (...args: Parameters<GithubApp["pullRequest"]>) => (hanging.machine ? new Promise(() => {}) : github.pullRequest(...args)) });
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const afterWait = async <T>(run: Promise<T>): Promise<T | "hung"> => {
      const settled = Promise.race([run, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), MERGE_CHECK_WAIT_MS + 1))]);
      await vi.advanceTimersByTimeAsync(MERGE_CHECK_WAIT_MS + 1);
      return settled;
    };
    expect(await afterWait(w.requestApproval(requestOf()))).toBe("recorded");
    expect(await afterWait(w.requestApproval(requestOf({ pr: 81, digest: "b".repeat(64) })))).toBe("recorded");
    expect(errors()).toEqual(["MergeCheckTimeoutError", "MergeCheckTimeoutError"]);
    hanging.machine = false;
    await approve();
    hanging.machine = true;
    expect(await afterWait(w.answers())).toEqual([expect.objectContaining({ word: "approved" }), expect.objectContaining({ word: "approved" })]);
    expect(errors()).toEqual(["MergeCheckTimeoutError", "MergeCheckTimeoutError"]);
    expect(MERGE_CHECK_WAIT_MS).toBeLessThan(API_FUNCTION_TIMING.functionTimeoutSeconds * 1_000);
  });
});

describe("依頼の行が既にある送り直し", () => {
  it("最初の要求がチェックを付ける前に途切れても、送り直しで先頭に待ちを付ける", async () => {
    const options: FakeOptions = { refused: true };
    const { w, checkOn } = await waitingMerge(options);
    expect(checkOn(HEAD)).toBeNull();
    options.refused = false;
    expect(await w.requestApproval(requestOf())).toBe("recorded");
    expect(checkOn(HEAD)).toBe("pending");
    expect((await w.read(human(OWNER), "approvals.list", { state: "waiting" })).items).toHaveLength(1);
  });
});

describe("承認の要らない PR は、待たずに成功になる", () => {
  it("本番へ出す承認の依頼が無い PR は、成功にする", async () => {
    const { github, checkOn } = fakeGithub();
    const w = world({ github });
    expect(await syncMergeCheck(github, w.db, PRJ, "acme/web", 81)).toMatchObject({ state: "success", reason: "not_required" });
    expect(checkOn(HEAD)).toBe("success");
  });

  it("要求の承認だけを待った PR は、マージに人の承認が要らないので成功にする", async () => {
    const { w, github, checkOn } = await waitingMerge({}, { step: "approve_requirement" });
    expect(checkOn(HEAD)).toBeNull();
    expect(await syncMergeCheck(github, w.db, PRJ, "acme/web", 80)).toMatchObject({ state: "success", reason: "not_required" });
  });

  it("プロジェクトに登録していないリポジトリと、GitHub App の無い設置では、チェックを付けない", async () => {
    const { github, posted } = fakeGithub();
    const w = world({ github });
    expect(await syncMergeCheck(github, w.db, PRJ, "acme/unknown", 81)).toBe("MergeCheckUnregisteredError");
    expect(await syncMergeCheck(null, w.db, PRJ, "acme/web", 81)).toBeNull();
    expect(posted).toEqual([]);
  });
});

describe("承認の後に中身が変わると、成功が外れる", () => {
  it("承認の後にコミットが足された先頭は、成功にせず待ちにする", async () => {
    const { w, github, pull, answer, checkOn } = await waitingMerge();
    expect(await answer()).toMatchObject({ ok: true });
    await w.answers();
    expect(checkOn(HEAD)).toBe("success");
    pull.head = PUSHED;
    expect(await syncMergeCheck(github, w.db, PRJ, "acme/web", 80)).toMatchObject({ state: "pending", reason: "waiting" });
    expect(checkOn(PUSHED)).toBe("pending");
  });

  it("承認した先頭と違う先頭で答えを渡しても、今の先頭を成功にしない", async () => {
    const { w, pull, answer, checkOn } = await waitingMerge();
    expect(await answer()).toMatchObject({ ok: true });
    pull.head = PUSHED;
    await w.answers();
    expect(checkOn(PUSHED)).toBe("pending");
  });
});

describe("GitHub App がチェックを付ける", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  // granted は、App に Commit statuses の書き込みがあり、リポジトリが導入の範囲にあるか
  function app(granted: boolean) {
    const requests: { path: string; body: Record<string, unknown> }[] = [];
    const fetch = async (input: Request): Promise<Response> => {
      const { pathname } = new URL(input.url);
      requests.push({ path: pathname, body: (await input.json()) as Record<string, unknown> });
      if (pathname.endsWith("/access_tokens")) return granted ? Response.json({ token: "example-token" }, { status: 201 }) : Response.json({}, { status: 422 });
      return Response.json({}, { status: 201 });
    };
    const clock = createClock(() => T0);
    const github = createGithubApp({ appId: "77", clientId: "acme-client", slug: "acme-app", clientSecretId: "secret", privateKeyId: "key" }, async () => privateKey, { clock, log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}), fetch });
    return { github, requests };
  }

  it("token をそのリポジトリの Commit statuses の書き込みだけに絞り、先頭のコミットに承認のチェックを付ける", async () => {
    const { github, requests } = app(true);
    expect(await github.commitStatus(1001, "acme/Web", HEAD, { state: "pending", description: "人の承認を待っている" })).toBe("set");
    expect(requests).toEqual([
      { path: "/app/installations/1001/access_tokens", body: { repositories: ["Web"], permissions: { statuses: "write" } } },
      { path: `/repos/acme/Web/statuses/${HEAD}`, body: { state: "pending", context: MERGE_CHECK_CONTEXT, description: "人の承認を待っている" } },
    ]);
  });

  it("App に権限が無いか導入の範囲に無いリポジトリは、付けずに refused を返す", async () => {
    const { github, requests } = app(false);
    expect(await github.commitStatus(1001, "acme/Web", HEAD, { state: "success", description: "人の承認は要らない" })).toBe("refused");
    expect(requests.map((r) => r.path)).toEqual(["/app/installations/1001/access_tokens"]);
  });
});
