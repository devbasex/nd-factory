import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "../src/io.ts";
import { scanSecretCandidates } from "../src/secret-scan.ts";
import { createSecretPlanQueue, ndSecretTransferCommand, type PlacedSecretPlan, planEntriesOf, secretPlanRequestsOf } from "../src/secret-transfer-plans.ts";
import { readRelay } from "../src/approval-triages.ts";
import type { SessionPlace } from "../src/session-approvals.ts";

// 相談しながら送る（docs/nd-factory/secret-transfer.md の「相談しながら送る」、T1・T2・T3）。「ndf-home」のセッションの中の `nd-secret-transfer` が、
// 共有の場所へ依頼を書き、nd ランタイムが PC で探して API へ送り、結果を書き戻すまで。作り物のホームに作り物の値を置き、値がコンテナ・会話・API のどこにも出ないことを見る

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const REQUEST_ID = "01890a5d-ac96-474b-8cce-000000000001";
/** どこにも出てはいけない、作り物の値 */
const VALUES = ["acme-openai-value-0001", "acme-sso-start-0003", "acme-gh-value-0006"];

let home: string;
let relayRoot: string;
const put = async (path: string, body: string): Promise<void> => {
  await mkdir(dirname(join(home, path)), { recursive: true });
  await writeFile(join(home, path), body);
};
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-secret-plan-")));
  relayRoot = join(home, "relay");
  await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(home, ".config", "nd-relay", "container-id"), SESSION);
  await mkdir(join(relayRoot, SESSION), { recursive: true });
  await put(".zshrc", [`export OPENAI_API_KEY=${VALUES[0]}`, `export GH_TOKEN=${VALUES[2]}`, "export EDITOR=vim"].join("\n"));
  await put(".aws/config", `[profile acme]\nsso_start_url = https://${VALUES[1]}.example.com\n`);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const plansDir = () => join(relayRoot, SESSION, "secret-transfers");

/** nd ランタイムの代わりに、置かれた依頼を読み、決めた結果を書く。依頼の中身を返す */
function fakeRuntime(outcome: (request: Record<string, unknown>) => object) {
  const seen: Record<string, unknown>[] = [];
  const sleep = async () => {
    const names = (await readdir(plansDir()).catch(() => [])).filter((name) => name.endsWith(".request"));
    for (const name of names) {
      const request = JSON.parse(await readFile(join(plansDir(), name), "utf8")) as Record<string, unknown>;
      seen.push(request);
      await writeFile(join(plansDir(), name.replace(/\.request$/, ".result")), JSON.stringify(outcome(request)));
    }
  };
  return { seen, sleep };
}

async function command(args: string[], sleep?: () => Promise<void>) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { home, out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
  const code = await ndSecretTransferCommand(args, io, { relayRoot, pollMs: 1, waitMs: 5, ...(sleep === undefined ? {} : { sleep }) });
  return { code, out, err };
}

describe("コンテナの中の nd-secret-transfer", () => {
  it("scan は PC が探した候補を番号つきで出して控え、plan は控えの候補を指す案を出す。確定と値の下位のコマンドは無い", async () => {
    const { candidates } = await scanSecretCandidates(home);
    const runtime = fakeRuntime((request) => (request["action"] === "scan" ? { result: "scanned", candidates } : { result: "planned" }));
    const scanned = await command(["scan"], runtime.sleep);
    expect(scanned.code).toBe(0);
    expect(scanned.out.join("\n")).toContain("OPENAI_API_KEY");
    expect(scanned.out.join("\n")).toContain("会話に貼るよう利用者に頼まないでください");
    expect(runtime.seen).toEqual([{ request_id: expect.any(String), action: "scan" }]);
    // 控えた候補は candidates でもう一度読める
    expect((await command(["candidates"])).out).toEqual(scanned.out.slice(1, 1 + candidates.length));

    const token = candidates.findIndex((c) => c.name === "OPENAI_API_KEY");
    await writeFile(join(home, "plan.json"), JSON.stringify({ entries: [{ candidate: token, note: "要約の作業に使う", project_ids: ["prj_01890a5d-ac96-774b-bcce-000000000001"] }] }));
    const planned = await command(["plan", "--file", join(home, "plan.json")], runtime.sleep);
    expect(planned.code).toBe(0);
    expect(planned.out.join("\n")).toContain("PC から転送");
    expect(runtime.seen[1]).toEqual({
      request_id: expect.any(String),
      action: "plan",
      entries: [{ candidate: token, holder: "user", team_id: null, name: "OPENAI_API_KEY", project_ids: ["prj_01890a5d-ac96-774b-bcce-000000000001"], delivery: candidates[token]?.delivery, replace: false, note: "要約の作業に使う" }],
    });
    // 確定と値を扱う下位のコマンドは無い（T3）
    for (const action of ["confirm", "deliver", "send"]) expect((await command([action])).code).toBe(2);
    // コンテナのどこにも値が出ない（T1）
    const files = await Promise.all((await readdir(plansDir())).map((name) => readFile(join(plansDir(), name), "utf8")));
    const written = JSON.stringify([scanned, planned, runtime.seen, files]);
    for (const value of VALUES) expect(written).not.toContain(value);
  });

  it("ミッションのセッションでは、転送を始めたことを出す。断られたら、どの行がなぜ断られたかを出して 1 で終わる", async () => {
    const { candidates } = await scanSecretCandidates(home);
    await command(["scan"], fakeRuntime(() => ({ result: "scanned", candidates })).sleep);
    await writeFile(join(home, "plan.json"), JSON.stringify({ entries: [{ candidate: candidates.findIndex((c) => c.name === "OPENAI_API_KEY"), note: "要約の作業に使う" }] }));
    const plan = (outcome: object) => command(["plan", "--file", join(home, "plan.json")], fakeRuntime(() => outcome).sleep);
    expect(await plan({ result: "transferred" })).toMatchObject({ code: 0, out: [expect.stringContaining("転送を始めました")] });
    const refusals: [object, RegExp][] = [
      [{ reason: "not_found", index: 0 }, /entries\[0\]: .*プロジェクト.*何も送っていません/],
      [{ reason: "name_taken", index: 0 }, /entries\[0\]: .*replace/],
      [{ reason: "runtime_outdated" }, /^この PC の nd ランタイムが転送を扱えません/],
      [{ reason: "state_mismatch" }, /state_mismatch/],
    ];
    for (const [refusal, text] of refusals) expect(await plan({ result: "refused", ...refusal })).toMatchObject({ code: 1, out: [], err: [expect.stringMatching(text)] });
  });

  it("切った候補の残りの数と全部を見る方法を、scan と candidates の両方に出す。数の無い前の版の結果と控えでは出さない", async () => {
    const { candidates } = await scanSecretCandidates(home);
    const scan = (found: object) => command(["scan"], fakeRuntime(() => ({ result: "scanned", ...found })).sleep);
    const shown = async () => (await command(["candidates"])).out;
    expect((await scan({ candidates, candidates_rest: 12 })).out.join("\n")).toMatch(/候補はほかに 12 件.*全部は.*~\/\.zshrc.*~\/\.ssh/);
    expect((await shown()).at(-1)).toContain("候補はほかに 12 件");

    expect((await scan({ candidates })).out.join("\n")).not.toContain("候補はほかに");
    const rows = await shown();
    expect(rows).toHaveLength(candidates.length);
    // 前の版の控えは、候補の一覧だけ
    await writeFile(join(plansDir(), "last-candidates.json"), JSON.stringify(candidates));
    expect(await shown()).toEqual(rows);
  });

  it("探す前の plan と、「写す」でない候補を指す案は、依頼を書かずに断る", async () => {
    await writeFile(join(home, "plan.json"), JSON.stringify({ entries: [{ candidate: 0, note: "x" }] }));
    const before = await command(["plan", "--file", join(home, "plan.json")]);
    expect([before.code, before.err.join("\n")]).toEqual([1, expect.stringContaining("nd-secret-transfer scan")]);

    const { candidates } = await scanSecretCandidates(home);
    await command(["scan"], fakeRuntime(() => ({ result: "scanned", candidates })).sleep);
    const gh = candidates.findIndex((c) => c.name === "GH_TOKEN");
    await writeFile(join(home, "plan.json"), JSON.stringify({ entries: [{ candidate: gh, note: "x" }] }));
    const runtime = fakeRuntime(() => ({ result: "planned" }));
    const refused = await command(["plan", "--file", join(home, "plan.json")], runtime.sleep);
    expect([refused.code, refused.err.join("\n")]).toEqual([2, expect.stringContaining("copy の候補")]);
    expect(runtime.seen).toEqual([]);
  });

  it("「ndf-home」でないセッションでは、API が断った理由を出して 1 で終わり、候補を出さない", async () => {
    const { code, out, err } = await command(["scan"], fakeRuntime(() => ({ result: "refused", reason: "not_solo" })).sleep);
    expect([code, out, err.join("\n")]).toEqual([1, [], expect.stringContaining("「ndf-home」のセッションではない")]);
    expect((await command(["candidates"])).code).toBe(1);
  });

  it("案のファイルの省いた欄は候補の値を使い、team_id を書いた行はチームの置き場にする", () => {
    const candidates = [{ name: "ACME_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, advice: "copy", reason: "secret_suffix", tool: null, delivery: "always", selected: true }] as const;
    expect(planEntriesOf({ entries: [{ candidate: 0, note: "n", team_id: "team_01890a5d-ac96-774b-bcce-000000000001", name: "ACME_TOKEN_B" }] }, candidates)).toEqual([
      { candidate: 0, holder: "team", team_id: "team_01890a5d-ac96-774b-bcce-000000000001", name: "ACME_TOKEN_B", project_ids: [], delivery: "always", replace: false, note: "n" },
    ]);
    // 値の欄は形の上で受けない
    expect(planEntriesOf({ entries: [{ candidate: 0, note: "n", value: "x" }] }, candidates)).toEqual(expect.stringContaining("案の形が違います"));
  });
});

describe("nd-secret-transfer の終わり方", () => {
  it.each([
    [["scan", "--unknown"], 2],
    [[], 1],
    [["send"], 1],
    [["plan"], 1],
    [["scan", "--file", "a.json"], 1],
  ])("形の違う呼び方 %j は、使い方を出して 2 で終わる", async (args, lines) => {
    const { code, out, err } = await command(args);
    expect([code, out, err.length, err.at(-1)]).toEqual([2, [], lines, expect.stringMatching(/^使い方:/)]);
  });

  it("セッションのコンテナの中でなければ、そう出して 1 で終わる", async () => {
    await rm(join(home, ".config"), { recursive: true });
    expect(await command(["scan"])).toEqual({ code: 1, out: [], err: ["nd-secret-transfer は、「ndf-home」のセッションのコンテナの中で実行します"] });
  });

  it("結果が届かないときと、送れなかったときは、1 で終わる", async () => {
    expect(await command(["scan"])).toMatchObject({ code: 1, out: [], err: [expect.stringContaining("結果が届きませんでした")] });
    expect(await command(["scan"], fakeRuntime(() => ({ result: "failed", text: "HTTP 500" })).sleep)).toEqual({ code: 1, out: [], err: ["送れませんでした: HTTP 500"] });
  });

  it("候補が無ければ、無いと出す。案を JSON として読めなければ 2 で終わる", async () => {
    const scanned = await command(["scan"], fakeRuntime(() => ({ result: "scanned", candidates: [] })).sleep);
    expect([scanned.code, scanned.out[1]]).toEqual([0, "候補は見つかりませんでした"]);
    const missing = join(home, "missing.json");
    expect(await command(["plan", "--file", missing])).toEqual({ code: 2, out: [], err: [`案 ${missing} を JSON として読めません`] });
  });
});

describe("nd ランタイムが依頼を受け渡す", () => {
  const placeWith = (stdout: string) => {
    const calls: (readonly string[])[] = [];
    const place: SessionPlace = { container_id: SESSION as SessionPlace["container_id"], run: () => async (args) => (calls.push(args), { code: 0, stdout, stderr: "" }) };
    return { place, calls };
  };

  it("コンテナの結果の無い依頼を読み、そのコンテナのものにする。形の違う依頼（値の欄を持つものを含む）は読まない", async () => {
    const entry = { candidate: 0, holder: "user", team_id: null, name: "ACME_TOKEN", project_ids: [], delivery: "ask", replace: false, note: "n" };
    const lines = [`secret-transfers/${REQUEST_ID}.request\t${JSON.stringify({ request_id: REQUEST_ID, action: "scan" })}`, `secret-transfers/01890a5d-ac96-474b-8cce-000000000002.request\t${JSON.stringify({ request_id: "01890a5d-ac96-474b-8cce-000000000002", action: "plan", entries: [{ ...entry, value: "x" }] })}`];
    const { place, calls } = placeWith(lines.join("\n"));
    expect(secretPlanRequestsOf(await readRelay(place))).toEqual([{ request_id: REQUEST_ID, action: "scan", container_id: SESSION }]);
    expect(calls[0]?.at(-1)).toBe(`/nd-relay/${SESSION}`);
  });

  it("探す依頼は PC で探した候補だけを送り、案は nd ランタイムが探した候補に当てる。API が断った探す依頼の候補は覚えない。値はどこにも送らない（T1・T2）", async () => {
    const queue = createSecretPlanQueue(() => scanSecretCandidates(home));
    const scan: PlacedSecretPlan = { request_id: REQUEST_ID, action: "scan", container_id: SESSION };
    const plan: PlacedSecretPlan = { request_id: "01890a5d-ac96-474b-8cce-000000000003", action: "plan", entries: [{ candidate: 0, holder: "user", team_id: null, name: "OPENAI_API_KEY", project_ids: [], delivery: "ask", replace: false, note: "n" }], container_id: SESSION };
    expect(await queue.prepare(plan)).toEqual({ outcome: { result: "refused", reason: "scan_first" } });

    const first = await queue.prepare(scan);
    if (!("send" in first)) throw new Error("探す依頼を送れない");
    expect(first.send).toEqual({ session_id: SESSION, ...first.found, entries: [] });
    expect(queue.outcomeOf(scan, first.found, { result: "refused", reason: "not_solo" })).toEqual({ result: "refused", reason: "not_solo" });
    expect(await queue.prepare(plan)).toEqual({ outcome: { result: "refused", reason: "scan_first" } });

    expect(queue.outcomeOf(scan, first.found, { result: "recorded", scan_id: "scn_01890a5d-ac96-774b-bcce-000000000001" })).toEqual({ result: "scanned", ...first.found });
    const second = await queue.prepare(plan);
    expect(second).toEqual({ send: { session_id: SESSION, ...first.found, entries: plan.action === "plan" ? plan.entries : [] }, found: first.found });
    expect(queue.outcomeOf(plan, first.found, { result: "recorded", scan_id: "scn_01890a5d-ac96-774b-bcce-000000000002" })).toEqual({ result: "planned" });
    expect(queue.outcomeOf(plan, first.found, { result: "transferred", scan_id: "scn_01890a5d-ac96-774b-bcce-000000000002", transfer_id: "stf_01890a5d-ac96-774b-bcce-000000000004" })).toEqual({ result: "transferred" });
    expect(queue.outcomeOf(plan, first.found, { result: "refused", reason: "name_taken", index: 0 })).toEqual({ result: "refused", reason: "name_taken", index: 0 });
    const sent = JSON.stringify([first, second]);
    for (const value of VALUES) expect(sent).not.toContain(value);
  });

  it("切った候補の残りの数を、API への探す依頼・案と、コンテナへの結果に付ける", async () => {
    const queue = createSecretPlanQueue(async () => ({ candidates: [], candidates_rest: 4 }));
    const scan: PlacedSecretPlan = { request_id: REQUEST_ID, action: "scan", container_id: SESSION };
    const first = await queue.prepare(scan);
    if (!("send" in first)) throw new Error("探す依頼を送れない");
    expect(first.send.candidates_rest).toBe(4);
    expect(queue.outcomeOf(scan, first.found, { result: "recorded", scan_id: "scn_01890a5d-ac96-774b-bcce-000000000001" })).toEqual({ result: "scanned", candidates: [], candidates_rest: 4 });
    expect(await queue.prepare({ ...scan, action: "plan", entries: [] })).toMatchObject({ send: { candidates_rest: 4 } });
  });

  it("同じ依頼を 2 回送らず、結果を書いた依頼は読み直しても足さない", () => {
    const queue = createSecretPlanQueue(async () => ({ candidates: [] }));
    const item: PlacedSecretPlan = { request_id: REQUEST_ID, action: "scan", container_id: SESSION };
    expect(queue.add([item])).toBe(true);
    expect(queue.add([item])).toBe(false);
    expect(queue.next()).toEqual(item);
    queue.settle(item);
    expect(queue.add([item])).toBe(false);
    expect(queue.next()).toBeNull();
  });
});
