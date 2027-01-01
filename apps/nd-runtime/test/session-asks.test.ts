import { approvalRequest } from "@nd-factory/contracts/machine-endpoint";
import { ndfAskShowArgs } from "@nd-factory/contracts/ndf-run";
import { describe, expect, it } from "vitest";
import { cut } from "../src/approvals.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { OUTPUT_BROKEN } from "../src/ndf-runs.ts";
import { type AskApproval, type Asks, answerAsk, askOf, readAsks, tellRevisions } from "../src/session-asks.ts";

// `ndf ask` の質問を読み、依頼の資料にする（docs/nd-factory/detail/decisions.md の「質問を会話の中で受ける」）

const question = (over: Record<string, unknown> = {}) => ({
  version: 1,
  id: "0123456789abcdef0123456789abcdef",
  source: "ndf-ask:environment",
  question: "有料の検証環境を足すか",
  blocked: "e2e の場所が決まらない",
  findings: ["環境は 1 つ（src/env.ts:10）"],
  evidence: [
    { kind: "file", ref: "src/env.ts:10", excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false },
    { kind: "issue", ref: "acme/api#34", url: "https://github.com/acme/api/issues/34", excerpt: "請求の一覧", clipped: false, redacted: false },
  ],
  options: [
    { label: "足す", changes: "費用が増える", compare: { 費用: "増える" }, sample: "ENVIRONMENTS = 2" },
    { label: "足さない", changes: "待つ", compare: { 費用: "変わらない" } },
  ],
  recommendation: { option: "足さない", reason: "待ちは 1 日" },
  reversible: "後から足せる",
  repo: "/work/web",
  session: "0c1d2e3f-0000-4000-8000-000000000001",
  asked_at: "2026-12-13T23:00:00+09:00",
  state: "waiting",
  answer: null,
  retracted: null,
  delivered_at: null,
  ...over,
});
const json = (code: number, value: unknown): CommandResult => ({ code, stdout: JSON.stringify(value), stderr: "" });

describe("askOf", () => {
  it("回答を待つ質問から、送れる形の依頼の資料を作る", () => {
    const ask = askOf(question());
    expect(ask).toMatchObject({ asker: "0c1d2e3f-0000-4000-8000-000000000001", repo: "/work/web", issue: null, step: "ask", what: "有料の検証環境を足すか" });
    expect(ask?.material.ask).toMatchObject({
      question_id: "0123456789abcdef0123456789abcdef",
      options: [{ label: "足す", compare: [{ name: "費用", value: "増える" }], sample: "ENVIRONMENTS = 2" }, { label: "足さない", sample: null }],
      evidence: [{ url: null, command: null }, { url: "https://github.com/acme/api/issues/34" }],
      changes_if: null,
      reversible: "後から足せる",
      asked_at: "2026-12-13T14:00:00.000Z",
    });
    const { asker: _asker, repo: _repo, about: _about, ...request } = ask!;
    expect(approvalRequest.safeParse({ container_id: "ses_01890a5d-ac96-774b-bcce-000000000001", repository: "acme/web", pr: null, ...request }).error).toBeUndefined();
  });

  it("要約値は中身だけで決まり、回答を受け取った時刻では変わらない。中身が変われば変わる", () => {
    const digest = askOf(question())?.digest;
    expect(askOf(question({ delivered_at: "2026-12-13T15:00:00+00:00" }))?.digest).toBe(digest);
    expect(askOf(question({ blocked: "別の理由" }))?.digest).not.toBe(digest);
  });

  it("抜粋は、伏せ字を通してから行と字の上限で切る", () => {
    const token = `ghp_${"A1b2".repeat(9)}`;
    const long = Array.from({ length: 60 }, (_, i) => `行 ${i}`).join("\n");
    const ask = askOf(question({ evidence: [{ kind: "output", ref: "out.txt", command: "make", excerpt: `token=${token}`, clipped: false, redacted: false }, { kind: "file", ref: "a.ts:1-60", excerpt: long, clipped: false, redacted: false }] }));
    const [secret, clipped] = ask?.material.ask?.evidence ?? [];
    expect(secret).toMatchObject({ redacted: true, clipped: false, command: "make" });
    expect(JSON.stringify(ask)).not.toContain(token);
    expect(clipped?.clipped).toBe(true);
    expect(clipped?.excerpt.split("\n")).toHaveLength(48);
  });

  const LINK = { kind: "pr", url: "https://github.com/acme/api/pull/7", title: "請求の一覧の PR" };

  it("links にだけ書いた資料を、根拠の後ろに並べる。読めない形なら質問だけを出す", () => {
    const ask = askOf(question({ links: [LINK] }));
    expect(ask?.material.ask?.evidence.map((e) => e.ref)).toEqual(["src/env.ts:10", "acme/api#34", "請求の一覧の PR"]);
    expect(ask?.material.ask?.evidence[2]).toEqual({ kind: "link", ref: LINK.title, command: null, note: null, url: LINK.url, excerpt: "", clipped: false, redacted: false });
    expect(ask?.material).toMatchObject({ truncated: [] });
    expect(ask?.material.omitted).toBeUndefined();
    expect(askOf(question({ links: "壊れた値" }))?.material.ask?.evidence).toHaveLength(2);
  });

  it("設計の承認の質問だけに、Issue の番号と、機能を移す先のリポジトリを重ねずに添える（#3675）", () => {
    const rows = ["project.phase", "project.branch_strategy"].map((key) => ({ repository: "acme/notify", key, value: "development" }));
    const designOf = (decide: object | undefined) => askOf(question({ decide }))?.material.ask?.design;
    const condition = "decide: 設計の承認: https://github.com/acme/web/pull/80";
    expect(designOf({ issue: 12, condition, settings: { path: "issues/12/design.md", rows } })).toEqual({ issue: 12, targets: ["acme/notify"] });
    expect(designOf({ issue: 12, condition })).toEqual({ issue: 12, targets: [] });
    expect(designOf({ issue: 12, condition, settings: { rows: Array.from({ length: 21 }, (_, k) => ({ repository: `acme/part-${k}` })) } })).toEqual({ issue: 12, targets: [] });
    expect(designOf({ issue: 12, condition: "decide: 保存する日数（30 か 90）", settings: { rows } })).toBeUndefined();
    expect(designOf(undefined)).toBeUndefined();
  });

  it("要約値は、links の無い質問では links を読まない版のまま変わらず、links が変われば変わる", () => {
    const digest = "2ee93bc538f546e395479845825db91072dd91c8f6fab90245146391c4c82a17";
    expect(askOf(question())?.digest).toBe(digest);
    expect(askOf(question({ links: [] }))?.digest).toBe(digest);
    const linked = askOf(question({ links: [LINK] }))?.digest;
    expect(linked).not.toBe(digest);
    expect(askOf(question({ links: [{ ...LINK, url: "https://github.com/acme/api/pull/8" }] }))?.digest).not.toBe(linked);
  });

  it("links の秘密の形を伏せ、伏せたことを添える", () => {
    const token = `ghp_${"A1b2".repeat(9)}`;
    const ask = askOf(question({ links: [{ ...LINK, title: `資料 ${token}` }] }));
    expect(JSON.stringify(ask)).not.toContain(token);
    expect(ask?.material.ask?.evidence[2]?.redacted).toBe(true);
  });

  it("上限で切った項目の名前と、件数を減らした数を持たせる。ちょうど上限なら切ったと言わない", () => {
    const many = (count: number) => Array.from({ length: count }, (_, i) => `事実 ${i}`);
    const compare = Object.fromEntries(many(22).map((name) => [name, "同じ"]));
    const [evidence] = question().evidence;
    const ask = askOf(
      question({
        question: "長".repeat(2_001),
        findings: many(23),
        evidence: Array.from({ length: 21 }, () => evidence),
        links: Array.from({ length: 24 }, () => LINK),
        options: question().options.map((o) => ({ ...o, compare })),
      }),
    );
    expect(ask?.material.truncated.toSorted()).toEqual(["compare", "evidence", "findings", "links", "question"]);
    expect(ask?.material.omitted).toEqual([
      { name: "findings", count: 3 },
      { name: "evidence", count: 1 },
      { name: "links", count: 4 },
      { name: "compare", count: 2 },
    ]);
    const { asker: _asker, repo: _repo, about: _about, ...request } = ask!;
    expect(approvalRequest.safeParse({ container_id: "ses_01890a5d-ac96-774b-bcce-000000000001", repository: "acme/web", pr: null, ...request }).error).toBeUndefined();
    const just = askOf(question({ question: "長".repeat(2_000), findings: many(20), links: Array.from({ length: 20 }, () => LINK) }))?.material;
    expect(just?.truncated).toEqual([]);
    expect(just?.omitted).toBeUndefined();
  });

  it("上限より長い URL は、途中で切らずに外し、項目の名前を持たせる", () => {
    const ask = askOf(question({ links: [{ ...LINK, url: `https://github.com/acme/api/blob/${"a".repeat(500)}` }] }));
    expect(ask?.material.ask?.evidence[2]?.url).toBeNull();
    expect(ask?.material.truncated).toEqual(["links"]);
  });

  it.each([
    ["回答の来た質問", { state: "answered" }],
    ["選択肢が 1 つしかない質問", { options: [{ label: "足す", changes: "費用" }] }],
  ])("%s は送らない", (_name, over) => {
    expect(askOf(question(over))).toBeNull();
  });
});

describe("readAsks", () => {
  it("ndf ask list を終わったものも含めて読み、依頼にするのは回答を待つ質問だけで、ID は終わったものも残す", async () => {
    const calls: string[][] = [];
    const ndf: CommandRunner = async (args) => (calls.push([...args]), json(0, { status: "ok", items: [question(), question({ id: "f".repeat(32), state: "retracted" })], metrics: { ask_version: 1 } }));
    expect(await readAsks(ndf, "/work/web")).toMatchObject({ waiting: [{ material: { ask: { question_id: "0123456789abcdef0123456789abcdef" } } }], ids: new Set(["0123456789abcdef0123456789abcdef", "f".repeat(32)]), unknown: 0 });
    expect(calls).toEqual([["--output-format=json", "ask", "list", "--all"]]);
  });

  it("ndf ask の無い古い NDF は空（会話は標準の質問で聞く）、読めなければ null、出力が壊れていれば壊れていると返す", async () => {
    expect(await readAsks(async () => json(2, { status: "stopped", cause: { kind: "invalid" } }), "/work/web")).toEqual({ waiting: [], malformed: [], ids: new Set(), unknown: 0 });
    expect(await readAsks(async () => json(1, {}), "/work/web")).toBeNull();
    expect(await readAsks(async () => ({ code: 0, stdout: "壊れた出力", stderr: "" }), "/work/web")).toBe(OUTPUT_BROKEN);
  });
});

// 現状固定: 回答が効かなかったときに、人へ見せる理由の文
describe("answerAsk", () => {
  const answer = { question_id: "0123456789abcdef0123456789abcdef", option: "足す", note: null, by: "acme" };

  it.each([
    ["打てた", json(0, {}), { state: "ok", text: null }],
    ["先に閉じていた", json(1, { summary: "止めた", cause: { kind: "precondition", detail: "取り下げ済み" } }), { state: "closed", text: "取り下げ済み" }],
    ["要約だけがある", json(1, { summary: "止めた" }), { state: "failed", text: "止めた" }],
    ["理由が読めない", { code: 3, stdout: "壊れた出力", stderr: "" }, { state: "failed", text: "ndf が終了コード 3 で終わった" }],
    ["理由が長い", json(1, { summary: "あ".repeat(3_000) }), { state: "failed", text: cut("あ".repeat(3_000), 2_000) }],
  ])("%s", async (_name, result, expected) => {
    expect(await answerAsk(async () => result, "/work/web", answer)).toEqual(expected);
  });

  it.each([
    ["ETIMEDOUT", "ndf が時間内に戻らなかった"],
    ["ENOENT", "ndf を起動できなかった"],
  ])("%s で投げたら打てなかったことにする", async (code, text) => {
    expect(await answerAsk(async () => Promise.reject(Object.assign(new Error(code), { code })), "/work/web", answer)).toEqual({ state: "failed", text });
  });
});

// `ndf ask` の検証依頼（NDF 12.4.6 の ask.schema.json の verification。中身は作り物）を読み、区分 verify の依頼の資料にする
// （docs/nd-factory/detail/decisions.md の「検証依頼」）
const verification = (over: Record<string, unknown> = {}) => ({
  version: 1,
  id: "fedcba9876543210fedcba9876543210",
  kind: "verification",
  source: "ndf-ask:verification",
  question: "検証リクエスト: 本物の SSO の設定で、セッションから AWS にログインできること",
  request: {
    title: "本物の SSO の設定で、セッションから AWS にログインできること",
    target: { ref: "#123", title: "セッションのコンテナで AWS を使えるようにする", version: "nd ランタイム 0.14.0" },
    purpose: "済むと #123 を閉じられる",
    why_you: "あなたの AWS のアカウントでのログインが要る",
    cost: "約 5 分。動いているセッションには影響しない",
    preparation: "PC に AWS の SSO の設定があること",
    steps: [
      { open: "設定 → シークレット", do: "「AWS（SSO の設定）」を選び、設定を貼り付けて保存する", expect: "一覧に 1 行増える" },
      { open: "新しいセッション", do: "1 のシークレットを選んで始める", expect: "会話が始まる" },
    ],
    rollback: "設定 → シークレットで、1 の行を削除する",
    condition: "human: 本物の SSO の設定で AWS にログインできることを確かめる",
  },
  options: [
    { label: "期待どおり", changes: "着手の条件の行にチェックを付ける" },
    { label: "期待と違う", changes: "不具合として起票する" },
    { label: "できない", changes: "理由を Issue に残す" },
  ],
  repo: "/work/web",
  session: "0c1d2e3f-0000-4000-8000-000000000001",
  asked_at: "2026-12-17T21:00:00+00:00",
  state: "waiting",
  answer: null,
  retracted: null,
  delivered_at: null,
  issue: null,
  ...over,
});

describe("askOf（検証依頼）", () => {
  it("回答を待つ検証依頼から、対象の Issue を指す区分 verify の依頼の資料を、書式の欄と手順の順のまま作る", () => {
    const ask = askOf(verification());
    expect(ask).toMatchObject({ asker: "0c1d2e3f-0000-4000-8000-000000000001", repo: "/work/web", issue: 123, step: "ask_verification", what: "本物の SSO の設定で、セッションから AWS にログインできること" });
    expect(ask?.material.ask).toBeUndefined();
    expect(ask?.material.verify).toEqual({
      question_id: "fedcba9876543210fedcba9876543210",
      title: "本物の SSO の設定で、セッションから AWS にログインできること",
      target: { ref: "#123", title: "セッションのコンテナで AWS を使えるようにする", version: "nd ランタイム 0.14.0" },
      purpose: "済むと #123 を閉じられる",
      why_you: "あなたの AWS のアカウントでのログインが要る",
      cost: "約 5 分。動いているセッションには影響しない",
      preparation: "PC に AWS の SSO の設定があること",
      steps: [
        { open: "設定 → シークレット", do: "「AWS（SSO の設定）」を選び、設定を貼り付けて保存する", expect: "一覧に 1 行増える" },
        { open: "新しいセッション", do: "1 のシークレットを選んで始める", expect: "会話が始まる" },
      ],
      rollback: "設定 → シークレットで、1 の行を削除する",
      asked_at: "2026-12-17T21:00:00.000Z",
      has_condition: true,
    });
    const { asker: _asker, repo: _repo, about: _about, ...request } = ask!;
    expect(approvalRequest.safeParse({ container_id: "ses_01890a5d-ac96-774b-bcce-000000000001", repository: "acme/web", pr: null, ...request }).error).toBeUndefined();
  });

  it("受け入れテストの行の ID と、着手の条件の無いことを送る", () => {
    const { condition: _condition, ...request } = verification().request;
    expect(askOf(verification({ request: { ...request, acceptance_test_id: "0123456789abcdef" } }))?.material.verify).toMatchObject({ acceptance_test_id: "0123456789abcdef", has_condition: false });
  });

  it("上限で切った項目の名前を持たせる。切っていなければ空", () => {
    const { request } = verification();
    expect(askOf(verification())?.material.truncated).toEqual([]);
    const long = "長".repeat(2_001);
    const cutOne = askOf(verification({ request: { ...request, purpose: long, steps: [{ open: "設定", do: long, expect: "保存される" }] } }));
    expect(cutOne?.material.truncated).toEqual(["purpose", "steps"]);
  });

  it("要約値は手順が変われば変わり、質問の要約値とも重ならない", () => {
    const digest = askOf(verification())?.digest;
    expect(askOf(verification({ delivered_at: "2026-12-17T22:00:00+00:00" }))?.digest).toBe(digest);
    const steps = [{ open: "設定", do: "保存する", expect: "保存される" }];
    expect(askOf(verification({ request: { ...verification().request, steps } }))?.digest).not.toBe(digest);
    expect(digest).not.toBe(askOf(question())?.digest);
  });

  it("欄の秘密の形は伏せ字にしてから送る", () => {
    const token = `ghp_${"A1b2".repeat(9)}`;
    const ask = askOf(verification({ request: { ...verification().request, preparation: `token=${token} を用意する` } }));
    expect(ask).not.toBeNull();
    expect(JSON.stringify(ask)).not.toContain(token);
  });

  it.each([
    ["回答の来た検証依頼", { state: "answered" }],
    ["手順の無い検証依頼", { request: { ...verification().request, steps: [] } }],
    ["こうなれば正しいの無い手順", { request: { ...verification().request, steps: [{ open: "設定", do: "保存する" }] } }],
    ["対象が番号でない", { request: { ...verification().request, target: { ref: "acme/web#1", title: "題", version: "1" } } }],
  ])("%s は送らない", (_name, over) => {
    expect(askOf(verification(over))).toBeNull();
  });

  it("ndf ask list に質問と検証依頼が混ざっても、どちらも読む", async () => {
    const ndf: CommandRunner = async () => json(0, { status: "ok", items: [question(), verification()], metrics: { ask_version: 1 } });
    expect(await readAsks(ndf, "/work/web")).toMatchObject({ waiting: [{ step: "ask" }, { step: "ask_verification" }] });
  });

  it("検証依頼の「期待と違う」は、違った手順の番号を --step で渡す。ほかの回答には付けない", async () => {
    const calls: string[][] = [];
    const ndf: CommandRunner = async (args) => (calls.push([...args]), json(0, {}));
    await answerAsk(ndf, "/work/web", { question_id: "fedcba9876543210fedcba9876543210", option: "期待と違う", note: "一覧に行が増えない", by: "acme", step: 1 });
    await answerAsk(ndf, "/work/web", { question_id: "fedcba9876543210fedcba9876543210", option: "期待どおり", note: null, by: "acme" });
    expect(calls).toEqual([
      ["--output-format=json", "ask", "answer", "fedcba9876543210fedcba9876543210", "--option=期待と違う", "--note=一覧に行が増えない", "--by=acme", "--step=1"],
      ["--output-format=json", "ask", "answer", "fedcba9876543210fedcba9876543210", "--option=期待どおり", "--by=acme"],
    ]);
  });
});

// 現状固定（#1413）: 質問と検証依頼が同じに持つ欄（版・ID・時刻・状態・セッション・リポジトリ）の読み方
describe("askOf（質問と検証依頼が同じに持つ欄）", () => {
  const kinds = [
    ["質問", question],
    ["検証依頼", verification],
  ] as const;
  const rejected = [
    ["知らない版", { version: 2 }],
    ["32 桁の 16 進でない ID", { id: "0123456789ABCDEF0123456789ABCDEF" }],
    ["時刻帯の無い時刻", { asked_at: "2026-12-13T23:00:00" }],
    ["状態の無いもの", { state: undefined }],
    ["文字列でないセッション", { session: 1 }],
    ["文字列でないリポジトリ", { repo: 1 }],
  ] as const;
  for (const [kind, make] of kinds) {
    it.each(rejected)(`${kind}: %s は送らない`, (_name, over) => {
      expect(askOf(make(over))).toBeNull();
    });

    it(`${kind}: セッションとリポジトリが無ければ、どちらも null にして送る`, () => {
      expect(askOf(make({ session: null, repo: undefined }))).toMatchObject({ asker: null, repo: null });
    });
  }
});

// 直しの番号（#3581。`ndf ask revise` は同じ ID のまま中身を直し、直した回数を revision で返す）
describe("直しの番号", () => {
  const revisionOf = (ask: ReturnType<typeof askOf>) => (ask?.material.ask ?? ask?.material.verify)?.revision;

  for (const [kind, make] of [
    ["質問", question],
    ["検証依頼", verification],
  ] as const) {
    it.each([0, 2])(`${kind}: 読んだ番号 %i を依頼の資料に持たせる`, (revision) => {
      expect(revisionOf(askOf(make({ revision })))).toBe(revision);
    });

    it.each([undefined, null, "x"])(`${kind}: 番号を返さない版か読めない番号（%s）なら、番号の無い依頼を出す`, (revision) => {
      const ask = askOf(make({ revision }));
      expect(ask).not.toBeNull();
      expect(revisionOf(ask)).toBeUndefined();
    });

    it(`${kind}: 要約値は直すたびに変わり、直していなければ番号を返さない版と同じ`, () => {
      const digests = [undefined, 0, 1, 2].map((revision) => askOf(make({ revision }))?.digest);
      expect(digests[1]).toBe(digests[0]);
      expect(new Set(digests).size).toBe(3);
    });
  }

  it("回答に付いた番号を --revision で渡す。0 も渡し、番号の無い回答には付けない", async () => {
    const calls: string[][] = [];
    const ndf: CommandRunner = async (args) => (calls.push([...args]), json(0, {}));
    const answer = { question_id: "0123456789abcdef0123456789abcdef", option: "足す", note: null, by: "acme" };
    for (const read of [{ revision: 2 }, { revision: 0 }, {}]) await answerAsk(ndf, "/work/web", { ...answer, ...read });
    expect(calls.map((args) => args.filter((arg) => arg.startsWith("--revision")))).toEqual([["--revision=2"], ["--revision=0"], []]);
  });
});

// 形に合わない質問の知らせ（#3490。docs/nd-factory/detail/decisions.md の「形に合わない質問の知らせ」）
describe("readAsks（形に合わないもの）", () => {
  const read = async (...items: unknown[]) => (await readAsks(async () => json(0, { items }), "/work/web")) as Asks;
  const ASK_ID = question().id;
  const VERIFY_ID = verification().id;

  it("形に合わない質問と検証依頼を、ID と合わない項目の名前で返し、合うものは依頼にする", async () => {
    const { steps: _steps, ...request } = verification().request;
    const { waiting, malformed } = await read(question({ findings: [], recommendation: { option: "足す" } }), verification({ request: { ...request, cost: 5 } }), question());
    expect(malformed).toEqual([
      { question_id: ASK_ID, kind: "ask", fields: ["findings", "recommendation.reason"] },
      { question_id: VERIFY_ID, kind: "verify", fields: ["request.cost", "request.steps"] },
    ]);
    expect(waiting).toHaveLength(1);
  });

  it("NDF の形には合うが、依頼の資料の形に合わないものも返す", async () => {
    const options = question().options.map((o) => ({ ...o, label: "長".repeat(1_000) }));
    expect((await read(question({ options }))).malformed).toEqual([{ question_id: ASK_ID, kind: "ask", fields: ["options.label"] }]);
  });

  it.each(["answered", "retracted"])("待っていないもの（%s）は、形に合わなくても返さない", async (state) => {
    expect((await read(question({ state, findings: [] }), verification({ state, request: null }))).malformed).toEqual([]);
  });

  it("状態も読めないものと、物でない行も返す。ID が形に合わなければ null にする", async () => {
    const { malformed } = await read(question({ id: "token-value", state: undefined }), "文");
    expect(malformed[0]).toEqual({ question_id: null, kind: "ask", fields: ["id", "state"] });
    expect(malformed[1]).toMatchObject({ question_id: null, kind: "ask", fields: expect.arrayContaining(["id", "question"]) as string[] });
  });

  it("質問の本文と値は返さない。質問を書いた会話が付けた、比べる観点の名前も返さない", async () => {
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const { malformed } = await read(question({ id: secret, question: secret, findings: secret, options: [{ label: "足す", changes: secret, compare: { [secret]: 1 } }, question().options[1]] }));
    expect(malformed).toEqual([{ question_id: null, kind: "ask", fields: ["id", "findings", "options.compare"] }]);
  });
});

describe("依頼の前置き（#3485）", () => {
  const SECRET = `ghp_${"A1b2".repeat(9)}`;
  const TEXTS = { premise: "検証環境の話", problem: "e2e の場所が足りない", to_decide: "環境を足すか" };
  const TARGET = { kind: "github", place: "acme/api#34", title: "検証環境の設計", version: "0123abc", url: "https://github.com/acme/api/issues/34", opened: "confirmed" };
  const headed = (over: Record<string, unknown> = {}) => question({ short_id: "01234567", asks_for: "choice", target: TARGET, ...TEXTS, background: "環境は 1 つを共有する", happens_next: "環境を作り始める", ...over });
  const requested = (over: Record<string, unknown> = {}) => {
    const base = verification();
    return { ...base, short_id: "fedcba98", request: { ...base.request, ...TEXTS, background: "SSO の話", ...over } };
  };

  it("質問の項目を届ける", () => {
    expect(askOf(headed())?.material.brief).toEqual({
      asks_for: "choice",
      target: { title: "検証環境の設計", version: "0123abc", url: "https://github.com/acme/api/issues/34" },
      ...TEXTS,
      background: "環境は 1 つを共有する",
      happens_next: "環境を作り始める",
      short_id: "01234567",
    });
  });

  it("承認の依頼は、頼んでいることを承認として届ける", () => {
    expect(askOf(headed({ asks_for: "approval" }))?.material.brief?.asks_for).toBe("approval");
  });

  it("検証依頼は、頼んでいることを作業にし、対象を別のリポジトリの Issue の URL も添えて届ける", () => {
    const target = { ref: "#123", title: "acme/api#7 SSO", version: "0.14.0" };
    expect(askOf(requested({ target }))?.material.brief).toEqual({ asks_for: "work", target: { title: target.title, version: "0.14.0" }, ...TEXTS, background: "SSO の話", short_id: "fedcba98" });
    const other = { ref: "acme/api#7", title: "SSO", url: "https://github.com/acme/api/issues/7" };
    expect(askOf(requested({ target: { ...target, other } }))?.material.brief?.target?.url).toBe(other.url);
  });

  it.each([
    ["質問", question],
    ["検証依頼", verification],
  ])("%s: 項目を持たない前の版の NDF の依頼は、前置きを持たない", (_kind, make) => {
    expect(askOf(make())?.material).not.toHaveProperty("brief");
  });

  it("質問の要約値は、項目が足されても変わらない", () => {
    expect(askOf(headed())?.digest).toBe(askOf(question())?.digest);
  });

  it.each([
    ["質問", (headline: unknown) => headed({ headline })],
    ["検証依頼", (headline: unknown) => requested({ headline })],
  ])("%s: 1 文の要約を届け、要約だけが違っても同じ要約値にする（#3980）", (_kind, make) => {
    const [first, second, none] = [make("環境を足すか"), make("検証環境を増やすか"), make(undefined)].map((raw) => askOf(raw));
    expect([first, second, none].map((ask) => ask?.material.brief?.headline)).toEqual(["環境を足すか", "検証環境を増やすか", undefined]);
    expect(new Set([first, second, none].map((ask) => ask?.digest)).size).toBe(1);
    // 長い要約と、シークレットの形を含む要約でも、依頼は出す
    expect([`鍵 ${SECRET}`, "長".repeat(3_000)].map((headline) => askOf(make(headline))?.material.brief?.headline)).toEqual(["[redacted]", "長".repeat(2_000)]);
  });

  it("読めない形の項目だけを省き、依頼は出す", () => {
    expect(askOf(headed({ asks_for: "other", target: "x", premise: 1, problem: " ", short_id: "短い" }))?.material.brief).toEqual({ to_decide: TEXTS.to_decide, background: "環境は 1 つを共有する", happens_next: "環境を作り始める" });
  });

  it("伏せ字を通してから上限で切り、切った項目の名前を前置きに持つ", () => {
    // 秘密が上限をまたぐ。先に切ると、残った切れ端が伏せ字に当たらない
    const premise = `${"あ".repeat(1_990)} ${SECRET}`;
    const ask = askOf(headed({ premise, problem: "い".repeat(2_001), target: { ...TARGET, url: `https://example.com/${"a".repeat(500)}` } }));
    expect(ask?.material.brief).toMatchObject({ problem: "い".repeat(2_000), target: { title: TARGET.title, version: TARGET.version } });
    expect(ask?.material.brief?.premise).toBe("[redacted]");
    expect(ask?.material.brief?.target).not.toHaveProperty("url");
    expect(ask?.material.brief?.truncated?.toSorted()).toEqual(["problem", "target"]);
    expect(ask?.material.truncated).toEqual([]);
  });

  describe("直した経緯", () => {
    // `ndf ask show` の全文（NDF 13.0.1 の brief.full_text の出力の形。中身は作り物）
    const full = (rows: string) => `# 質問: 足すか\n\n- 依頼の ID: 01234567\n\n## 前提\n\n検証環境の話\n\n## 直した経緯\n\n${rows}\n\n## 状態\n\n- 回答を待っている\n\n回答するときは、読んだ版として \`--revision 2\` を付ける`;
    const FIRST = "- 1 回目（2026-12-13T15:00:00.123456+00:00、会話 0c1d）: 件数を数え直した\n  - problem（前）: 前の課題\n  - problem（後）: 今の課題\n  - happens_next（前）: 無し\n  - happens_next（後）: 作り始める";
    const SECOND = `- 2 回目（2026-12-13T16:00:00+00:00）: 選択肢を足した\n鍵は ${SECRET}\n  - options（前）: []\n  - options（後）: []`;
    const told = async (summary: string | CommandResult, revision = 2) => {
      const asked = askOf(headed({ revision }))!;
      const calls: (readonly string[])[] = [];
      const ndf: CommandRunner = async (args) => {
        calls.push(args);
        return typeof summary === "string" ? json(0, { status: "ok", summary, items: [] }) : summary;
      };
      const [ask] = await tellRevisions(ndf, "/work/web", [asked]);
      return { asked, ask: ask as AskApproval, calls };
    };

    it("直した質問の全文から、時刻・理由・直した項目を古い順に届け、秘密の形を伏せる", async () => {
      const { ask, calls } = await told(full(`${FIRST}\n${SECOND}`));
      expect(calls).toEqual([ndfAskShowArgs("0123456789abcdef0123456789abcdef")]);
      expect(ask.material.brief?.revisions).toEqual([
        { at: "2026-12-13T15:00:00.123Z", reason: "件数を数え直した", fields: ["problem", "happens_next"] },
        { at: "2026-12-13T16:00:00.000Z", reason: "[redacted]", fields: ["options"] },
      ]);
    });

    it("一覧を読んだ後の直しは入れない", async () => {
      expect((await told(full(`${FIRST}\n${SECOND}`), 1)).ask.material.brief?.revisions).toHaveLength(1);
    });

    it("上限を超えた古い直しと長い理由を減らし、減らしたことを残す", async () => {
      const rows = Array.from({ length: 21 }, (_, i) => `- ${i + 1} 回目（2026-12-13T15:00:00+00:00）: 理由 ${i + 1}${"う".repeat(2_000)}`).join("\n");
      const brief = (await told(full(rows), 21)).ask.material.brief;
      expect(brief?.revisions).toHaveLength(20);
      expect(brief?.revisions?.[0]?.reason).toMatch(/^理由 2う/);
      expect(brief?.revisions?.[0]?.reason).toHaveLength(2_000);
      expect(brief?.truncated).toEqual(["revisions"]);
    });

    it("直していない質問では全文を読まない", async () => {
      const { ask, asked, calls } = await told(full(FIRST), 0);
      expect(calls).toEqual([]);
      expect(ask).toEqual(asked);
    });

    it.each([
      ["読めない", { code: 1, stdout: "", stderr: "作り物の失敗" }],
      ["経緯の章が無い", "# 質問: 足すか"],
      ["経緯の形が違う", full("- 直した")],
    ])("%s ときは、経緯の無いまま依頼を出す", async (_name, summary) => {
      const { ask, asked } = await told(summary);
      expect(ask).toEqual(asked);
    });
  });
});
