import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlaceApprovals } from "@nd-factory/contracts/runtime-channel/sessions";
import { createClock } from "@nd-factory/core/clock";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTriageQueue, ndApprovalsTriageCommand, outcomeOf, type PlacedTriage, readRelay, relayOf, triagesOf, writeTriageOutcome } from "../src/approval-triages.ts";
import { ndApprovalsCommand } from "../src/approvals-preview.ts";
import type { CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { issuerOf, sessionApprovalDue, type SessionPlace } from "../src/session-approvals.ts";

// オーガナイザーが先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」、#1385）。
// コンテナの中の `nd-approvals answer|escalate|withdraw` が共有の場所へ返しを書き、nd ランタイムが API へ送って結果を書き戻すまで

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const DIGEST = "a".repeat(64);
const QUESTION = "0123456789abcdef0123456789abcdef";
const SECRET = `ghp_${"A1b2".repeat(9)}`;
const RELAY = {
  language: "ja",
  title: "検証環境を今月だけ足してよいか",
  premise: "e2e を流す検証環境の話",
  problem: "共有の環境が埋まっている",
  to_decide: "今月だけ足すか",
  decide: "e2e を流す検証環境を、今月だけ足してよいか。",
  recommendation: { option: "今月だけ足す", reason: "今週の公開に必要です。" },
  points: ["共有の環境は来週まで埋まっている。", `待つと公開が 1 週間遅れる（鍵 ${SECRET}）。`],
  options: [
    { label: "今月だけ足す", description: "費用が増える" },
    { label: "待つ", description: "1 週間遅れる" },
  ],
  evidence: [{ kind: "issue", ref: "acme/web#34", title: "Issue #34", note: "今週の公開に含める" }],
};
// 読む資料の指す先を確かめるもの。メインリポジトリは acme/web で、ファイルとコミットは確かめずに決まった SHA で指す
const HEAD_SHA = "0a1b2c3d".repeat(5);
const CONTENT = { content: { kind: "issue" as const, title: "月で絞る" }, excerpt: "- [ ] 月で絞れる", clipped: false, redacted: false };
const MOCK_REF = "prj_01890a5d-ac96-774b-bcce-0000000000b1/doc_01890a5d-ac96-774b-bcce-0000000000d1";
const RESOLVER = { primary: "acme/web", commitOf: async () => ({ sha: HEAD_SHA }), contentOf: async () => CONTENT, mockOf: async () => ({ ref: MOCK_REF }), placesOf: async () => new Map(), commitPlaceOf: async () => "clone" as const };

let home: string;
let relayRoot: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-triage-")));
  relayRoot = join(home, "relay");
  await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(home, ".config", "nd-relay", "container-id"), SESSION);
  await mkdir(join(relayRoot, SESSION), { recursive: true });
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function fakeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { home, out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io, out, err };
}

const triagesDir = () => join(relayRoot, SESSION, "triages");

/** nd ランタイムの代わりに、置かれた返しを読み、結果を書く。返しの中身を返す */
function fakeRuntime(outcome: object) {
  const seen: Record<string, unknown>[] = [];
  const sleep = async () => {
    const names = (await readdir(triagesDir()).catch(() => [])).filter((name) => name.endsWith(".request"));
    for (const name of names) {
      seen.push(JSON.parse(await readFile(join(triagesDir(), name), "utf8")) as Record<string, unknown>);
      await writeFile(join(triagesDir(), name.replace(/\.request$/, ".result")), JSON.stringify(outcome));
    }
  };
  return { seen, sleep };
}

const command = (args: string[], deps: Parameters<typeof ndApprovalsTriageCommand>[3] = {}) => {
  const { io, out, err } = fakeIo();
  const [action = "", ...rest] = args;
  // 控えはテストの置き場に書く（コンテナの中の本物の置き場に書かない）
  return ndApprovalsTriageCommand(action, rest, io, { relayRoot, pollMs: 1, waitMs: 5, ledgerPath: join(home, "ledger.jsonl"), resolver: RESOLVER, ...deps }).then((code) => ({ code, out, err }));
};

describe("コンテナの中の nd-approvals answer・escalate・withdraw", () => {
  it("使い方に、モックはスクリプトを動かさなくても主な場面が見える形で出すことを書く（#4072）", async () => {
    const { code, err } = await command(["escalate"]);
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("スクリプトを動かさなくても主な場面が見える形");
  });

  it("自分で答える返しを共有の場所に書き、nd ランタイムが書き戻した結果を出して 0 で終わり、ファイルを片付ける", async () => {
    const runtime = fakeRuntime({ result: "recorded" });
    const { code, out } = await command(["answer", DIGEST, "--word", "reply", "--option", "足さない", "--text", "待ちは 1 日"], { sleep: runtime.sleep });
    expect([code, out]).toEqual([0, ["受けました"]]);
    expect(runtime.seen).toEqual([{ request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string, digest: DIGEST, action: "answer", word: "reply", option: "足さない", text: "待ちは 1 日" }]);
    expect(await readdir(triagesDir())).toEqual([]);
  });

  it("人へ出す返しは、取り次ぎの資料のファイルを読み、読む資料に ref から作ったリンクと、仕組みが取った中身を付けて送る形にする（#1488・#1506）", async () => {
    const file = join(home, "relay.json");
    await writeFile(file, JSON.stringify(RELAY));
    const runtime = fakeRuntime({ result: "recorded" });
    expect((await command(["escalate", DIGEST, "--file", file], { sleep: runtime.sleep })).code).toBe(0);
    expect(runtime.seen[0]).toMatchObject({ action: "escalate", digest: DIGEST });
    expect(runtime.seen[0]?.["relay"]).toEqual({
      ...RELAY,
      free_text: true,
      evidence: [{ kind: "issue", ref: "acme/web#34", title: "Issue #34", command: null, note: "今週の公開に含める", url: "https://github.com/acme/web/issues/34", ...CONTENT }],
    });
  });

  it("モックは共有文書を指す形にして先頭に置き、URL を持たせない。モックの無い理由はそのまま送る（#1698）", async () => {
    const mock = { kind: "mock", ref: "https://nd.example.com/p/x/docs?doc=y", title: "パネルのモック", note: "分ける・まとめるを試せる" };
    expect(await relayOf({ ...RELAY, evidence: [mock, ...RELAY.evidence] }, RESOLVER)).toMatchObject({ relay: { evidence: [{ kind: "mock", ref: MOCK_REF, title: mock.title, url: null }, { kind: "issue" }] } });
    expect(await relayOf({ ...RELAY, evidence: [mock] }, { ...RESOLVER, mockOf: async () => ({ problem: "見つかりません" }) })).toEqual({ problems: ["evidence[0].ref: 見つかりません"] });
    expect(await relayOf({ ...RELAY, no_mock: "見た目を変えない設計" }, RESOLVER)).toMatchObject({ relay: { no_mock: "見た目を変えない設計" } });
  });

  it("取り下げる返しの結果が断られたら、理由を出して 1 で終わる", async () => {
    const runtime = fakeRuntime({ result: "refused", status: 409, reason: "cannot_withdraw" });
    const { code, out } = await command(["withdraw", DIGEST, "--reason", "自分で決めた"], { sleep: runtime.sleep });
    expect([code, out]).toEqual([1, ["断られました（409 cannot_withdraw）"]]);
    expect(runtime.seen[0]).toMatchObject({ action: "withdraw", reason: "自分で決めた" });
  });

  it("キューの失敗を人へ回す返しは、わけと人がすることを送る。どちらかが無ければ 2 で終わる（#1507）", async () => {
    const runtime = fakeRuntime({ result: "recorded" });
    expect((await command(["escalate-failure", DIGEST, "--reason", "権限が無い", "--todo", "権限を付ける"], { sleep: runtime.sleep })).code).toBe(0);
    expect(runtime.seen[0]).toMatchObject({ action: "escalate-failure", digest: DIGEST, reason: "権限が無い", todo: "権限を付ける" });
    expect((await command(["escalate-failure", DIGEST, "--reason", "権限が無い"])).code).toBe(2);
  });

  it("決めた時間のうちに結果が届かなければ 1 で終わり、返しを残さない", async () => {
    const { code, err } = await command(["withdraw", DIGEST, "--reason", "x"], { sleep: async () => undefined });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("結果が届きませんでした");
    expect(await readdir(triagesDir())).toEqual([]);
  });

  it.each([
    [["answer", DIGEST]],
    [["answer", DIGEST, "--word", "maybe"]],
    [["answer", "abc", "--word", "approved"]],
    [["escalate", DIGEST]],
    [["withdraw", DIGEST]],
  ])("引数の誤りは、書かずに 2 で終わる: %j", async (args) => {
    expect((await command(args)).code).toBe(2);
    expect(await readdir(triagesDir()).catch(() => [])).toEqual([]);
  });

  it("取り次ぎの資料の形が違えば送らない（選択肢は 2〜4 個、利用者の言語は決めた名前）", async () => {
    const head = { premise: "検証環境の話", problem: "場所が足りない", to_decide: "足すか", target: { title: "検証環境の設計", version: "0123abc", url: "https://github.com/acme/web/issues/34" } };
    expect(await relayOf({ ...RELAY, ...head }, RESOLVER)).toMatchObject({ relay: head });
    expect(await relayOf({ ...RELAY, options: RELAY.options.slice(0, 1) }, RESOLVER)).toEqual({ problems: ["options: 2 個以上"] });
    expect(await relayOf({ ...RELAY, language: "klingon" }, RESOLVER)).toMatchObject({ problems: [expect.stringMatching(/^language: .+ のどれか$/) as string] });
    expect(await relayOf({ ...RELAY, summary: "前の版の要約" }, RESOLVER)).toEqual({ problems: ["資料: 知らない項目 summary があります"] });
    expect(await relayOf({ ...RELAY, evidence: [{ ...RELAY.evidence[0], url: "https://github.com/acme/web/issues/34" }] }, RESOLVER)).toEqual({ problems: ["evidence[0]: 知らない項目 url があります"] });
    // 中身は仕組みが実物から取るので、捌く AI が書く欄は無い（#1506）
    for (const key of ["excerpt", "content"]) expect(await relayOf({ ...RELAY, evidence: [{ ...RELAY.evidence[0], [key]: "AI が書いた抜粋" }] }, RESOLVER)).toEqual({ problems: [`evidence[0]: 知らない項目 ${key} があります`] });
    expect(await relayOf({ ...RELAY, evidence: [{ ...RELAY.evidence[0], note: RELAY.points[0] }] }, RESOLVER)).toEqual({ problems: ["evidence[0].note: points[0] と同じ文です。この資料のどこに何が書いてあるかを書いてください"] });
    expect(await relayOf(RELAY, RESOLVER)).toMatchObject({ relay: { free_text: true, evidence: [{ kind: "issue", url: "https://github.com/acme/web/issues/34" }] } });
  });

  it("上限を超える文・リンクにできない資料・読めない ref は、場所と直し方を 1 行ずつ出して 2 で終わり、送らない（#1488）", async () => {
    const file = join(home, "relay.json");
    await writeFile(
      file,
      JSON.stringify({
        ...RELAY,
        decide: "足すか。急ぐか。",
        points: ["あ".repeat(151)],
        evidence: [{ kind: "output", ref: "npm test", title: "テストの出力", note: "落ちた" }],
      }),
    );
    const { code, err } = await command(["escalate", DIGEST, "--file", file]);
    expect(code).toBe(2);
    expect(err[0]).toBe(
      [
        "取り次ぎの資料を直してください（場所: 直し方）:",
        "  decide: 1 文にしてください（今は 2 文）",
        "  points[0]: 150 文字までにしてください（今は 151 文字）",
        "  evidence[0].kind: output はリンクにできません。mock・file・issue・commit のどれかを指すか、分かったことを points に書いてください",
      ].join("\n"),
    );
    expect(await readdir(triagesDir()).catch(() => [])).toEqual([]);
    await writeFile(file, JSON.stringify({ ...RELAY, evidence: [{ kind: "issue", ref: "devbasex/ai-plugins", title: "t", note: "n" }] }));
    expect((await command(["escalate", DIGEST, "--file", file])).err[0]).toBe("取り次ぎの資料を直してください（場所: 直し方）:\n  evidence[0].ref: devbasex/ai-plugins を読めません。issue は owner/name#番号[:節の見出し] か #番号[:節の見出し] で書いてください");
  });

  it("使い方の文に、決めること・要点・読む資料の書き方と、選択肢の word の値（承認と検証依頼）を書く", async () => {
    const { err } = await command(["escalate", DIGEST]);
    const usage = err.join("\n");
    expect(usage).toContain("decide（決めること。1 文）");
    for (const part of ["premise（前提", "problem（課題", "to_decide（決めたいこと", "target（承認の対象", "元の依頼にあった承認の対象は target に、資料（ファイル・Issue・PR・コミット）は evidence に残す", "そのファイルを持つ PR を evidence で指す", "evidence に書かなくてよい", "プロジェクトに登録していないリポジトリのファイルとコミットと、見つからないコミットも、evidence に書かない"]) expect(usage).toContain(part);
    expect(usage).toContain("points（要点。1〜5 個で 1 つ 1 文）");
    expect(usage).toContain("kind は mock・file・issue・commit のどれか");
    expect(usage).toContain("承認は word に approved・request_changes");
    expect(usage).toContain("検証依頼は as_expected・cannot のどれか");
  });

  it("nd-approvals の下のコマンドとして振り分ける", async () => {
    const { io } = fakeIo();
    expect(await ndApprovalsCommand(["answer", DIGEST], io, undefined, relayRoot)).toBe(2);
  });
});

describe("サーバーが受けなかった人へ出す返し（#3614）", () => {
  it.each([
    ["待たせている依頼", { status: 409, reason: "repository_unregistered", text: "待たせています" }, "受けられませんでした（repository_unregistered）: 待たせています"],
    ["前に断られた依頼", { status: 404, reason: "body_invalid", text: "承認の資料の形が違います" }, "断られました（404 body_invalid）: 承認の資料の形が違います"],
  ])("理由を出して 1 で終わる: %s", async (_name, refused, line) => {
    const file = join(home, "relay.json");
    await writeFile(file, JSON.stringify(RELAY));
    const { code, out } = await command(["escalate", DIGEST, "--file", file], { sleep: fakeRuntime({ result: "refused", ...refused }).sleep });
    expect([code, out]).toEqual([1, [line]]);
  });
});

describe("捌きの控え（#1447）", () => {
  const AT = new Date("2026-12-19T03:00:00.000Z");
  const ledger = () => join(home, "triage", "ledger.jsonl");
  const lines = async () => (await readFile(ledger(), "utf8").catch(() => "")).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
  const withLedger = (outcome: object, path = ledger()) => ({ sleep: fakeRuntime(outcome).sleep, ledgerPath: path, clock: createClock(() => AT.getTime()) });

  it.each([
    [["answer", DIGEST, "--word", "reply", "--option", "足さない", "--text", `待ちは 1 日。鍵 ${SECRET}`], { action: "answer", word: "reply" }],
    [["withdraw", DIGEST, "--reason", `自分で決めた ${SECRET}`], { action: "withdraw", word: null }],
  ])("受けられたら、時刻・digest・Issue・返し・理由の 1 行を足し、秘密らしい値は伏せる: %j", async (args, expected) => {
    const { code } = await command(args, withLedger({ result: "recorded", issue: "acme/web#34" }));
    expect(code).toBe(0);
    const written = await lines();
    expect(written).toEqual([{ at: AT.toISOString(), digest: DIGEST, issue: "acme/web#34", ...expected, reason: expect.any(String) as string }]);
    expect(written[0]?.["reason"]).not.toContain(SECRET);
  });

  it("人へ出したら、取り次ぎの資料の決めることを理由にする。前の版の nd ランタイムが Issue を返さなければ null にする", async () => {
    const file = join(home, "relay.json");
    await writeFile(file, JSON.stringify(RELAY));
    expect((await command(["escalate", DIGEST, "--file", file], withLedger({ result: "recorded" }))).code).toBe(0);
    expect(await lines()).toEqual([{ at: AT.toISOString(), digest: DIGEST, issue: null, action: "escalate", word: null, reason: RELAY.decide }]);
  });

  it("続けて捌くと、控えに行が足されていく", async () => {
    await command(["withdraw", DIGEST, "--reason", "1 つめ"], withLedger({ result: "recorded" }));
    await command(["withdraw", DIGEST, "--reason", "2 つめ"], withLedger({ result: "recorded" }));
    expect((await lines()).map(({ reason }) => reason)).toEqual(["1 つめ", "2 つめ"]);
  });

  it.each([
    ["断られた", { result: "refused", status: 409, reason: "cannot_withdraw" }],
    ["送れなかった", { result: "failed", text: "サーバーへ届かない" }],
  ])("%s返しは、控えに書かない", async (_name, outcome) => {
    expect((await command(["withdraw", DIGEST, "--reason", "x"], withLedger(outcome))).code).toBe(1);
    expect(await lines()).toEqual([]);
  });

  it("結果が届かなかった返しは、控えに書かない", async () => {
    expect((await command(["withdraw", DIGEST, "--reason", "x"], { sleep: async () => undefined, ledgerPath: ledger() })).code).toBe(1);
    expect(await lines()).toEqual([]);
  });

  it("控えを書けなくても捌きは成功で終わり、書けなかったことを出す", async () => {
    // 控えの置き場の親がファイルなので、書けない
    const blocker = join(home, "blocker");
    await writeFile(blocker, "");
    const { code, out, err } = await command(["withdraw", DIGEST, "--reason", "x"], withLedger({ result: "recorded" }, join(blocker, "ledger.jsonl")));
    expect([code, out]).toEqual([0, ["受けました"]]);
    expect(err.join("\n")).toContain("捌きの控え");
  });
});

describe("nd ランタイムが返しを受け渡す", () => {
  /** コンテナの中の偽のコマンド。sh の打ち方を残し、決めた出力を返す */
  function placeWith(stdout: string, ndf: CommandRunner = async () => ({ code: 0, stdout: "{}", stderr: "" })) {
    const calls: { command: string; args: readonly string[]; input: string | undefined }[] = [];
    const place: SessionPlace = {
      container_id: SESSION as SessionPlace["container_id"],
      run: (command) => async (args, opts) => {
        calls.push({ command, args, input: opts?.input });
        return command === "ndf" ? await ndf(args) : { code: 0, stdout, stderr: "" };
      },
    };
    return { place, calls };
  }
  const REQUEST_ID = "01890a5d-ac96-474b-8cce-000000000001";
  const line = (item: object, id = REQUEST_ID) => `triages/${id}.request\t${JSON.stringify({ request_id: id, digest: DIGEST, ...item })}`;

  it("コンテナの結果の無い返しを読み、そのコンテナのものとして送る形にする。形の違う行と名前の合わない行は読まない", async () => {
    const { place, calls } = placeWith([line({ action: "withdraw", reason: "x" }), line({ action: "nope" }, "01890a5d-ac96-474b-8cce-000000000002"), `triages/01890a5d-ac96-474b-8cce-000000000003.request\t{`, "壊れた行"].join("\n"));
    expect(triagesOf(await readRelay(place))).toEqual([{ request_id: REQUEST_ID, container_id: SESSION, digest: DIGEST, action: "withdraw", reason: "x" }]);
    expect(calls[0]?.args.at(-1)).toBe(`/nd-relay/${SESSION}`);
  });

  it("どの置き場の依頼と、待っている質問と承認の印も、1 回のコマンドで読む。ほかの置き場の依頼は返しにしない", async () => {
    const other = "01890a5d-ac96-474b-8cce-000000000002";
    const { place, calls } = placeWith([line({ action: "withdraw", reason: "x" }), `storage/${other}.request\t{"request_id":"${other}"}`, "mark\t123 45", ""].join("\n"));
    const reading = await readRelay(place);
    expect(calls).toHaveLength(1);
    expect(reading.mark).toBe("123 45");
    expect([...reading.requests.keys()]).toEqual(["triages", "storage"]);
    expect(triagesOf(reading)).toHaveLength(1);
  });

  it("コンテナを読めなければ、依頼は無く、印は分からない", async () => {
    const place: SessionPlace = { container_id: SESSION as SessionPlace["container_id"], run: () => async () => ({ code: 1, stdout: "mark\t1 2", stderr: "" }) };
    expect(await readRelay(place)).toEqual({ container_id: SESSION, requests: new Map(), mark: null });
  });

  it("同じ返しを 2 回送らず、結果を書いた返しは読み直しても足さない", () => {
    const queue = createTriageQueue();
    const item = { request_id: REQUEST_ID, container_id: SESSION, digest: DIGEST, action: "withdraw", reason: "x" } as PlacedTriage;
    expect(queue.add([item])).toBe(true);
    expect(queue.add([item])).toBe(false);
    expect(queue.next()).toEqual([item]);
    queue.settle([item]);
    expect(queue.add([item])).toBe(false);
    expect(queue.next()).toEqual([]);
  });

  it("取り下げを受けたら NDF で質問を取り下げてから受けたと書き、取り下げられなければ理由を書く", async () => {
    const item = { request_id: REQUEST_ID, container_id: SESSION, digest: DIGEST, action: "withdraw", reason: "自分で決めた" } as PlacedTriage;
    const retracted: string[] = [];
    expect(await outcomeOf(item, { result: "recorded", question_id: QUESTION }, async (id, reason) => (retracted.push(`${id} ${reason}`), null), "acme/web#34")).toEqual({ result: "recorded", issue: "acme/web#34" });
    expect(retracted).toEqual([`${QUESTION} 自分で決めた`]);
    expect(await outcomeOf(item, { result: "recorded", question_id: QUESTION }, async () => "回答済みなので受けない")).toEqual({ result: "failed", text: "回答済みなので受けない" });
    expect(await outcomeOf(item, { result: "refused", status: 403, reason: "human_only" }, async () => null)).toEqual({ result: "refused", status: 403, reason: "human_only" });
    expect(await outcomeOf(item, undefined, async () => null)).toMatchObject({ result: "failed" });
  });

  it("待たせている依頼への返しは、受けたことにせず、理由のコードの付いた断りにする（#3493）", async () => {
    const escalate = { request_id: REQUEST_ID, container_id: SESSION, digest: DIGEST, action: "escalate", relay: RELAY } as unknown as PlacedTriage;
    expect(await outcomeOf(escalate, { result: "held", reason: "repository_unregistered", next: "register" }, async () => null)).toEqual({
      result: "refused",
      status: 409,
      reason: "repository_unregistered",
      text: "リポジトリがプロジェクトに登録されていないため、待たせています。依頼は持ち主に届いています。出し直さないでください",
    });
  });

  it("元の質問の選択肢に当たらない選択肢を持つ取り次ぎの資料が断られたら、当たらない選択肢と使える選択肢の名前を添える（#1489）", async () => {
    const options = [
      { label: "承認する", description: "そのまま進める" },
      { label: "直してから", description: "直してから進める" },
    ];
    const escalate = { request_id: REQUEST_ID, container_id: SESSION, digest: DIGEST, action: "escalate", relay: { ...RELAY, options, free_text: true, evidence: [] } } as unknown as PlacedTriage;
    const refused = { result: "refused", status: 400, reason: "item_invalid" } as const;
    const asked = ["承認する", "変更要求", "作らない"];
    expect(await outcomeOf(escalate, refused, async () => null, null, asked)).toEqual({
      ...refused,
      text: "元の質問の選択肢に当たらない選択肢があります（直してから）。options[].option に、使える選択肢 承認する・変更要求・作らない のどれかを書いてください",
    });
    // 当たる先を書いた資料と、質問でない依頼には添えない
    const mapped = { ...escalate, relay: { ...(escalate as { relay: object }).relay, options: [options[0], { ...options[1], option: "変更要求" }] } } as unknown as PlacedTriage;
    expect(await outcomeOf(mapped, refused, async () => null, null, asked)).toEqual(refused);
    expect(await outcomeOf(escalate, refused, async () => null, null, null)).toEqual(refused);
  });

  it("モックのリンクも無い理由も無い要求の承認の資料が断られたら、直し方を添える。ほかの依頼には添えない（#1698・#2560）", async () => {
    const escalate = { request_id: REQUEST_ID, container_id: SESSION, digest: DIGEST, action: "escalate", relay: { ...RELAY, free_text: true, evidence: [] } } as unknown as PlacedTriage;
    const refused = { result: "refused", status: 400, reason: "item_invalid" } as const;
    expect(await outcomeOf(escalate, refused, async () => null, null, null, "requirement")).toEqual({ ...refused, text: expect.stringContaining("no_mock") as string });
    expect(await outcomeOf(escalate, refused, async () => null)).toEqual(refused);
    expect(await outcomeOf(escalate, refused, async () => null, null, null, "merge")).toEqual(refused);
  });

  it("書き直しの 1 文の要約は、長くても断らずに切り、伏せ字を通して送る。空の文は書かれていないものにする（#3980）", async () => {
    const headline = async (text: string) => ((await relayOf({ ...RELAY, headline: text }, RESOLVER)) as { relay: { headline?: string } }).relay.headline;
    expect(await headline("検証環境を足すか")).toBe("検証環境を足すか");
    expect(await headline(`鍵 ${SECRET}`)).toBe("[redacted]");
    expect(await headline("長".repeat(3_000))).toBe("長".repeat(2_000));
    expect(await headline(" ")).toBeUndefined();
  });

  it("項目の抜けた書き直しが断られたら、抜けた項目の名前を 1 回ですべて添える（#3880）", async () => {
    const evidence = [
      { kind: "file", ref: "src/env.ts:10-12", url: null },
      { kind: "issue", ref: "#35", url: null },
      { kind: "output", ref: "npm test", url: null },
      { kind: "link", ref: "料金の表", url: "https://example.com/price" },
    ];
    const origin = { repository: "acme/web", material: { ask: { evidence }, brief: { target: { title: "検証環境の設計" } } } } as unknown as Parameters<typeof outcomeOf>[6];
    // 空の文は、書かれていないものとして送る
    const read = await relayOf({ ...RELAY, premise: "", problem: " ", to_decide: undefined }, RESOLVER);
    const relay = (read as { relay: object }).relay;
    const refused = { result: "refused", status: 400, reason: "item_invalid" } as const;
    const escalate = { request_id: REQUEST_ID, container_id: SESSION, digest: DIGEST, action: "escalate", relay } as unknown as PlacedTriage;
    const outcome = await outcomeOf(escalate, refused, async () => null, null, null, "ask", origin);
    expect(outcome).toEqual({
      ...refused,
      text: "次の項目が抜けています: 前提（premise）・課題（problem）・決めたいこと（to_decide）・承認の対象（target）・資料「acme/web:src/env.ts:10-12」（evidence の file）・資料「acme/web#35」（evidence の issue）。足してから、もう一度出してください。元の依頼は変わっていません",
    });
    // ほかの直し方と同時に当たれば、どちらも並べる
    expect(await outcomeOf(escalate, refused, async () => null, null, ["足す", "足さない"], "ask", origin)).toMatchObject({ text: expect.stringMatching(/選択肢に当たらない.+\n次の項目が抜けています: 前提/) as string });
  });

  it("抜けた項目の名前が長くても、コマンドは結果を読んで出す（#3880）", async () => {
    const text = `次の項目が抜けています: ${"あ".repeat(12_000)}`;
    const file = join(home, "relay.json");
    await writeFile(file, JSON.stringify(RELAY));
    const { code, out } = await command(["escalate", DIGEST, "--file", file], { sleep: fakeRuntime({ result: "refused", status: 400, reason: "item_invalid", text }).sleep });
    expect([code, out]).toEqual([1, [`断られました（400 item_invalid）: ${text}`]]);
  });

  describe("元の依頼のファイルが書き直しに無いとき（#3905）", () => {
    type Deps = NonNullable<Parameters<typeof command>[1]>;
    const evidence = [{ kind: "file", ref: "tmp/result.txt", command: null, note: null, url: null, excerpt: "結果", clipped: false, redacted: false }];
    const originOf = (async () => ({ repository: "acme/web", material: { ask: { evidence } } })) as unknown as NonNullable<Deps["originOf"]>;
    const escalate = async (outcome: object, deps: Deps) => {
      const file = join(home, "relay.json");
      await writeFile(file, JSON.stringify(RELAY));
      const runtime = fakeRuntime(outcome);
      const result = await command(["escalate", DIGEST, "--file", file], { sleep: runtime.sleep, ...deps });
      return { ...result, sent: (runtime.seen[0]?.["relay"] as { evidence: unknown[] }).evidence };
    };

    it("どこにも無いと確かめたファイルは、指せなかったことを書いた資料として送る", async () => {
      const resolver = { ...RESOLVER, placesOf: async () => new Map([["tmp/result.txt", { kind: "nowhere" as const }]]) };
      const { code, sent } = await escalate({ result: "recorded" }, { originOf, resolver });
      expect([code, sent.length]).toEqual([0, 2]);
      expect(sent[1]).toMatchObject({ kind: "file", ref: "acme/web:tmp/result.txt", url: null, note: expect.stringContaining("開けません") as string, excerpt: "結果" });
    });

    it.each<[string, Deps, string]>([
      ["ファイル", { originOf }, "資料「acme/web:tmp/result.txt」が既定のブランチか PR にあるかを確かめられませんでした"],
      ["元の依頼", { originOf: async () => null }, "元の依頼を読めず"],
    ])("%sを確かめられなければ足さずに送り、断られたら、確かめられなかったことを出す", async (_name, deps, note) => {
      const { code, out, sent } = await escalate({ result: "refused", status: 400, reason: "item_invalid", text: "次の項目が抜けています" }, deps);
      expect([code, sent.length]).toEqual([1, 1]);
      expect(out[1]).toContain(note);
    });
  });

  it("断られた結果に添えた文は、コマンドが理由に続けて出す", async () => {
    const runtime = fakeRuntime({ result: "refused", status: 400, reason: "item_invalid", text: "使える選択肢 承認する・変更要求" });
    const file = join(home, "relay.json");
    await writeFile(file, JSON.stringify(RELAY));
    const { code, out } = await command(["escalate", DIGEST, "--file", file], { sleep: runtime.sleep });
    expect([code, out]).toEqual([1, ["断られました（400 item_invalid）: 使える選択肢 承認する・変更要求"]]);
  });

  it("結果は、コンテナの中の同じ場所へ書き戻す", async () => {
    const { place, calls } = placeWith("");
    expect(await writeTriageOutcome(place, REQUEST_ID, { result: "recorded" })).toBe(true);
    expect(calls[0]?.args).toContain(`/nd-relay/${SESSION}/triages/${REQUEST_ID}.result`);
    expect(calls[0]?.input).toBe('{"result":"recorded"}');
  });
});

describe("依頼を出した者", () => {
  const approval = (source: "run" | "plan" | "ask", asker: string | null = null) => ({ source, asker });

  it("`ndf run` はワーカー、計画はレフェリー、質問は出した会話がそのコンテナのオーガナイザーかバトラーならその役、ほかはワーカー（#1446）", () => {
    const askers = new Map([
      ["organizer-1", "organizer"],
      ["butler-1", "butler"],
    ] as const);
    expect(issuerOf(approval("run"), askers)).toBe("worker");
    expect(issuerOf(approval("plan"), askers)).toBe("referee");
    expect(issuerOf(approval("ask", "organizer-1"), askers)).toBe("organizer");
    expect(issuerOf(approval("ask", "butler-1"), askers)).toBe("butler");
    expect(issuerOf(approval("ask", "worker-claude"), askers)).toBe("worker");
    expect(issuerOf(approval("ask"), askers)).toBe("worker");
  });

  it("サーバーへ送る依頼に出した者を添え、質問を出した会話と行の元は送らない", () => {
    const places: PlaceApprovals[] = [
      {
        container_id: SESSION as PlaceApprovals["container_id"],
        repository: "acme/web",
        approvals: [{ issue: null, pr: null, step: "ask", what: "足すか", digest: DIGEST, material: { summary: null, design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] }, repository: "acme/web", source: "ask", asker: "organizer-1" }],
        unread: [],
      },
    ];
    const request = sessionApprovalDue([{ container_id: SESSION, digest: DIGEST }], places, new Set(), () => new Map([["organizer-1", "organizer"]]));
    expect(request).toMatchObject({ container_id: SESSION, digest: DIGEST, issuer: "organizer" });
    expect(request).not.toHaveProperty("asker");
    expect(request).not.toHaveProperty("source");
    expect(sessionApprovalDue([{ container_id: SESSION, digest: DIGEST }], places)?.issuer).toBe("worker");
  });
});
