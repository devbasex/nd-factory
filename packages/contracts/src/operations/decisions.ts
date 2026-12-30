import { z } from "zod";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { developerMarkKind } from "../rows/audit.ts";
import { sha256Hex, STOP_TEXT_MAX, uuid as uuidValue } from "../rows/common.ts";
import { ANSWER_REASON_MAX, ASK_LABEL_MAX, approvalGate, approvalIssuer, type ApprovalMaterial, approvalMaterial, approvalWord, decisionState, deliveryReason, deliveryState, PULL_TITLE_MAX, PULL_TITLES_MAX, relayMaterial, triageReason, triageState, unreadWaitings, VERIFY_STEPS_MAX } from "../rows/decisions.ts";
import { containerId } from "../rows/local.ts";
import { heldRefusal } from "../refusal.ts";
import { githubIssueRef, githubRepo, issueTracker } from "../values.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy } from "./marks.ts";
import { pageItem, projectsItem } from "./paging.ts";
import { APPROVAL_A, byProject, list, MACHINE, one, ORG_ACTIVE, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";

// F11・F12: 承認の依頼と、人を待つものの数（受け持つ子 #8）
const { read, human } = ownedBy("#8");

// ---- 形 ----

const title = z.string().min(1).max(200);

// 一覧の行の共通の項目。rows/decisions.ts の承認の依頼の列に、承認待ちの一覧の 1 行の項目の
// 始めたオーガナイザー（無ければ空）を足す
const waitingRow = {
  project_id: idOf("prj"),
  organizer_id: idOf("org").nullable(),
  organizer_title: title.nullable(),
  issues: z.array(githubIssueRef).max(20),
  title,
  // 検証依頼のかかる時間と影響。ほかの区分は null
  estimate: z.string().min(1).max(200).nullable(),
  // 承認を取り直す依頼か。フロントが題の頭に印を付ける。無いことも許すわけは issuer と同じ（#3721）
  reasked: z.boolean().optional(),
  state: decisionState,
  waiting_since: at.nullable(),
  version,
  // 待っている実行の置き場。マシンの持ち主本人にだけ返し、会話と結びつけるのに使う
  place: z.strictObject({ machine_id: idOf("mch"), container_id: containerId, repository: githubRepo }).nullable(),
  // 人が今答えればそのまま進むか（docs/nd-factory/detail/decisions.md の「人が今答えられるものだけを出す」）。待っていない依頼は偽。
  // 「承認待ち・問い合わせ」の一覧・ベル・通知は、真の行だけを出す
  answerable: z.boolean(),
  // 依頼を出した者。API はいつも返し、行に値の無い前の依頼は null（推測で埋めない）。欄の無い前の応答も読めるよう、無いことも許す（#3178）
  issuer: approvalIssuer.nullish(),
  // 確かめられない依頼なら、出した側を確かめられない理由と件数（理由が届かなければ空の配列）。確かめられている依頼は null。無いことも許すわけは issuer と同じ（#3558）
  unconfirmed: unreadWaitings.nullish(),
  // 同じ Pull Request を待つ依頼をフロントがまとめるのに使う、PR の番号（無ければ null）と承認資料の要約値。無いことも許すわけは issuer と同じ（#3558）
  pr: z.int().min(1).nullish(),
  material_digest: sha256Hex.optional(),
  // 待たせている依頼（リポジトリの登録などが済むまで回答できない）の、理由と次にすること。待たせていなければ null。
  // 値があれば answerable（詳細では can_answer も）は偽だが、人が今手を打てば進むので、「承認待ち・問い合わせ」とベルに出す。無いことも許すわけは issuer と同じ（#3493）
  hold: heldRefusal.nullish(),
};
const approvalListRow = z.strictObject({
  approval_id: idOf("apr"),
  gate: approvalGate,
  ...waitingRow,
  // 人へ出る前に、先に捌いている者（期限の前だけ）。answerable が偽のわけのうち、これだけを見分ける。人へ出したものと、待っていない依頼は null
  triaged_by: triageState.exclude(["human"]).nullable(),
});
type ApprovalListRow = z.infer<typeof approvalListRow>;

// 一覧のアイテム。承認待ちの一覧は state に waiting を指して、プロジェクトごとに読む。
const listItem = z.strictObject({ state: decisionState.optional(), ...projectsItem, ...pageItem });

const text = z.string().min(1).max(ANSWER_REASON_MAX);

// 承認の答えの入力欄。差し戻しは理由が必須で、承認は理由を持たない。起票しない答えは任意。
// `ndf ask` の質問への回答は、選択肢の名前か文（reason）の少なくともどちらかを持つ（無ければ 400 item_invalid）。
// 検証依頼の答えは、期待どおり（任意のメモ）・期待と違う（違った手順の番号と起きたことが必須）・できない（理由が必須。後でも理由に書く）
const option = z.string().min(1).max(ASK_LABEL_MAX);
const verifyStepNumber = z.int().min(1).max(VERIFY_STEPS_MAX);
const APPROVAL_FIELDS = z.discriminatedUnion("answer", [
  z.strictObject({ answer: z.literal("approved") }),
  z.strictObject({ answer: z.literal("request_changes"), reason: text }),
  z.strictObject({ answer: z.literal("rejected"), reason: text.optional() }),
  z.strictObject({ answer: z.literal("reply"), option: option.optional(), reason: text.optional() }),
  z.strictObject({ answer: z.literal("as_expected"), reason: text.optional() }),
  z.strictObject({ answer: z.literal("different"), step: verifyStepNumber, reason: text }),
  z.strictObject({ answer: z.literal("cannot"), reason: text }),
]);

const body = z.string().min(1).max(20_000);
const visibility = z.enum(["private", "internal", "public"]);

// 承認の依頼の 1 件。依頼の行に、承認資料（docs/nd-factory/detail/decisions.md の「承認資料」）と答えを足す
const approvalDetail = z.strictObject({
  approval_id: idOf("apr"),
  gate: approvalGate,
  ...waitingRow,
  // 依頼のリポジトリのチケットの管理先。GitHub なら無い。フロントが、文の中の番号の行き先を決めるのに使う（#2359）
  tracker: issueTracker.optional(),
  delivery: deliveryState.nullable(),
  // 答えを渡せなかった理由。文（delivery_text）は、マシンの持ち主本人にだけ返す
  delivery_reason: deliveryReason.nullable(),
  delivery_text: z.string().max(STOP_TEXT_MAX).nullable(),
  // 読んでいる人が答えられるか（マシンの持ち主本人のログインだけ）
  can_answer: z.boolean(),
  // 待っている依頼に答えられない理由。答えられるときと、待っていない依頼と、待たせている依頼（hold に理由がある）は null（#1181）。
  // not_waiting は依頼を出した実行がもう待っていない、replaced は同じセッションが同じ承認を出し直した、unconfirmed は確かめられない依頼、not_owner はマシンの持ち主本人でない
  cannot_answer_reason: z.enum(["not_waiting", "replaced", "unconfirmed", "not_owner"]).nullable(),
  material_digest: sha256Hex,
  // 起票の依頼は持たない
  material: approvalMaterial.nullable(),
  // Issue の Pull Request。github は GitHub から読んだ今の値で、読めなければ空。要約値には入らない
  pull_request: z
    .strictObject({
      url: z.string().regex(/^https:\/\/github\.com\//).max(300),
      github: z
        .strictObject({
          head_sha: z.string().regex(/^[0-9a-f]{40}$/),
          changed_files: z.int().min(0),
          changed_lines: z.int().min(0),
          ci: z.enum(["success", "failure", "pending", "none"]),
        })
        .nullable(),
    })
    .nullable(),
  // 依頼の Pull Request と、資料の含む Pull Request（同じリポジトリのもの）の、GitHub から読んだ今のタイトル。読めなかったものは入らない。要約値には入らない
  pull_titles: z.array(z.strictObject({ number: z.int().min(1), title: z.string().max(PULL_TITLE_MAX) })).max(PULL_TITLES_MAX),
  // 起票の依頼の送信先と中身。outcome は承認の後の起票の結果（docs/nd-factory/detail/decisions.md の「起票の依頼」の I21）
  issue_request: z
    .strictObject({
      repository: githubRepo,
      visibility,
      compared_visibility: visibility,
      title,
      body,
      labels: z.array(z.string().min(1).max(50)).max(20),
      outcome: z.strictObject({ created: z.boolean(), reason: z.enum(["destination_unregistered", "visibility_widened"]).nullable() }).nullable(),
    })
    .nullable(),
  // developer_mode は、手元の Chrome の開発者モードの印。回答した本人が読むときだけ返す。
  // option は `ndf ask` の質問の回答で選んだ選択肢の名前、step は検証依頼の「期待と違う」で違った手順の番号
  answer: z
    .strictObject({ word: approvalWord, reason: text.nullable(), option: option.nullable(), step: verifyStepNumber.nullable(), answered_by_name: z.string().min(1).max(100), answered_at: at, developer_mode: developerMarkKind.nullable() })
    .nullable(),
  // オーガナイザーが人へ出すときに付け直した取り次ぎの資料（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」）。付けていなければ null
  relay: relayMaterial.nullable(),
  // 取り次ぎの資料を作った者。API はいつも返し、資料の無い依頼と、値の無い前の資料は null（推測で埋めない）。無いことも許すわけは issuer と同じ（#3178）
  relay_by: triageState.exclude(["human"]).nullish(),
  // 人へ出た理由。escalated はオーガナイザーが人へ出した、timed_out はオーガナイザーが期限までに捌かなかった、no_organizer はオーガナイザーがいなかった、disconnected は PC の接続が長く切れていて捌けなかった。
  // オーガナイザー待ちの依頼と、欄の無い前の依頼は null
  triage_reason: triageReason.nullable(),
});
type ApprovalDetail = z.infer<typeof approvalDetail>;

// ---- 見本 ----

const waiting = (over: Partial<ApprovalListRow>) => ({
  project_id: PROJECT_A,
  organizer_id: null,
  organizer_title: null,
  issues: ["acme/web#12"],
  title: "作り物の題",
  estimate: null,
  state: "waiting" as const,
  waiting_since: "2026-01-02T02:00:00.000Z",
  version: 1,
  place: null,
  answerable: true,
  ...over,
});
// 待っている実行の置き場。手元の会話の見本（local.ts）の、開発コンテナの会話と同じ所
const PLACE = { machine_id: MACHINE, container_id: "dev-1-a1b2c3", repository: "acme/api" };
// 検証依頼の置き場。手元の会話の見本の、もう 1 つの開発コンテナ（dev-2）。PLACE の会話に 4 枚目のカードを足すと、幅 360 px の会話の見本が画面の高さを超え、
// 開いた直後に末尾へ送られて、会話の上の操作のボタンが上の帯に半分隠れる（アクセシビリティの検査の target-size に当たる）
const VERIFY_PLACE = { ...PLACE, container_id: "dev-2-d4e5f6" };
const RELEASE_ID = `apr_${uuid(0xd062)}`;
const approval = (id: string, gate: ApprovalListRow["gate"], over: Partial<ApprovalListRow>): ApprovalListRow => ({ approval_id: id, gate, triaged_by: null, ...waiting(over) });

// 一覧では答えを待つのに、答えを送ると今の状態と食い違う見本の依頼。受付が終わった依頼と、資料が変わった依頼
// （approvals.answer の拒む見本。確定待ちが、つながった後に今の状態と合うものだけ確定することを確かめる）
const APPROVAL_CLOSED = `apr_${uuid(0xd042)}`;
// オーガナイザーが先に捌いている依頼と、その置き場（手元の会話の見本に無いコンテナ）
const HELD_ID = `apr_${uuid(0xd0b2)}`;
const HELD_PLACE = { ...PLACE, container_id: "dev-3-a7b8c9" };
const APPROVAL_CHANGED = `apr_${uuid(0xd052)}`;
// 要求の承認の、初回と取り直し
const REQUIREMENT_ID = `apr_${uuid(0xd0c2)}`;
const REQUIREMENT_AGAIN_ID = `apr_${uuid(0xd0d2)}`;

// 待ち始めた時刻は、API の返す順にせず混ぜる。フロントが古い順に並べ直すことを確かめられるようにする
const APPROVALS: ApprovalListRow[] = [
  approval(APPROVAL_A, "design", {
    title: "ログイン画面の設計の承認",
    organizer_id: ORG_ACTIVE,
    organizer_title: "ログイン画面の課題を進める",
    waiting_since: "2026-01-02T01:00:00.000Z",
  }),
  approval(`apr_${uuid(0xd012)}`, "other", { title: "新しい工程の承認", issues: ["acme/web#15"], waiting_since: "2026-01-02T02:30:00.000Z" }),
  approval(`apr_${uuid(0xd022)}`, "merge", {
    project_id: PROJECT_B,
    issues: ["acme/api#34"],
    title: "請求の API の本番へのマージ",
    waiting_since: "2026-01-02T00:30:00.000Z",
    place: PLACE,
  }),
  approval(RELEASE_ID, "release", { project_id: PROJECT_B, issues: [], title: "2.4.0 を出す確認", waiting_since: "2026-01-02T02:40:00.000Z", place: PLACE }),
  approval(`apr_${uuid(0xd072)}`, "ask", { project_id: PROJECT_B, issues: [], title: "有料の検証環境を足すか", waiting_since: "2026-01-02T02:50:00.000Z", place: PLACE }),
  approval(`apr_${uuid(0xd092)}`, "verify", { project_id: PROJECT_B, issues: ["acme/api#123"], title: "本物の SSO の設定で、セッションから AWS にログインできること", estimate: "約 5 分。動いているセッションには影響しない", waiting_since: "2026-01-02T02:55:00.000Z", place: VERIFY_PLACE }),
  approval(APPROVAL_CLOSED, "design", { title: "受付の終わった依頼の確認", waiting_since: "2026-01-02T01:40:00.000Z" }),
  approval(APPROVAL_CHANGED, "design", { title: "資料の変わった依頼の確認", waiting_since: "2026-01-02T01:50:00.000Z" }),
  approval(REQUIREMENT_ID, "requirement", { title: "請求の一覧の絞り込みを作ってよいか", issues: ["acme/web#18"], waiting_since: "2026-01-02T02:10:00.000Z" }),
  approval(REQUIREMENT_AGAIN_ID, "requirement", { title: "請求の CSV の書き出しを作ってよいか", issues: ["acme/web#19"], waiting_since: "2026-01-02T02:20:00.000Z" }),
  // ワーカーが出し、オーガナイザーが先に捌いている質問（#1385）。人が今答えられないので、フロントは並べない
  approval(HELD_ID, "ask", { project_id: PROJECT_B, issues: ["acme/api#40"], title: "オーガナイザーが捌いている質問", waiting_since: "2026-01-02T02:58:00.000Z", place: HELD_PLACE, answerable: false, issuer: "worker", triaged_by: "organizer" }),
];

const longest = { title: "t".repeat(200), issues: Array.from({ length: 20 }, (_, i) => `acme/web#${i + 1}`) };

// ---- 1 件の見本 ----

const DIGEST = "3f9a1c7e".repeat(8);
const ANSWERED_AT = "2026-01-02T03:10:00.000Z";
const HEAD = "0a1b2c3d".repeat(5);

const SUMMARY = [
  "## 目的",
  "",
  "ログイン画面から、利用者がサインインできるようにします。",
  "",
  "## 決めたこと",
  "",
  "- サインインは外部の IdP に任せます",
  "- [課題](https://github.com/acme/web/issues/12)",
  "",
  "<script>alert(1)</script>",
].join("\n");

const MATERIAL: ApprovalMaterial = {
  summary: SUMMARY,
  design_review: { skipped: null, rounds: 1, findings: [{ severity: "minor", aspect: "existing_code", path: "docs/design.md", line: 12, body: "戻り先の決まりを引く節が古い" }] },
  diff: ["diff --git a/docs/design.md b/docs/design.md", "--- a/docs/design.md", "+++ b/docs/design.md", "@@ -1 +1 @@", "-サインインは無い", "+サインインは外部の IdP に任せる"].join("\n"),
  merge: null,
  unknown_fields: [],
  truncated: [],
};

const DESIGN_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const designFile = (path: string) => ({ path, url: `https://github.com/acme/web/blob/${DESIGN_COMMIT}/${path}` });

const DESIGN: ApprovalDetail = {
  approval_id: APPROVAL_A,
  gate: "design",
  ...waiting({ title: "ログイン画面の設計の承認", organizer_id: ORG_ACTIVE, organizer_title: "ログイン画面の課題を進める", waiting_since: "2026-01-02T01:00:00.000Z" }),
  delivery: null,
  delivery_reason: null,
  delivery_text: null,
  can_answer: true,
  cannot_answer_reason: null,
  material_digest: DIGEST,
  // 先に作った設計書とモック（#2697）
  material: {
    ...MATERIAL,
    designs: [
      {
        state: "known",
        issue: 12,
        pr: 34,
        title: "サインインを作る",
        chapters: [{ ...designFile("docs/design.md"), chapter: "サインイン", change: "サインインを外部の IdP に任せると決めた" }],
        mocks: [
          { ...designFile("docs/mock/login-pc.png"), screen: "ログイン・PC" },
          { ...designFile("docs/mock/login-phone.png"), screen: "ログイン・スマートフォン" },
        ],
        changes: [],
      },
    ],
  },
  pull_request: null,
  pull_titles: [],
  issue_request: null,
  answer: null,
  relay: null,
  triage_reason: null,
};

// 要求の承認（#1960）。初回は、前に承認した受け入れ条件を持たない
const REQUIREMENT: ApprovalDetail = {
  ...DESIGN,
  approval_id: REQUIREMENT_ID,
  gate: "requirement",
  title: "請求の一覧の絞り込みを作ってよいか",
  issues: ["acme/web#18"],
  organizer_id: null,
  organizer_title: null,
  waiting_since: "2026-01-02T02:10:00.000Z",
  material: {
    ...MATERIAL,
    summary: null,
    design_review: null,
    diff: null,
    recommendation: "承認してよい。どの条件もテストで確かめられる",
    purpose: "請求が増え、目当ての月の請求を探すのに時間がかかっている",
    acceptance_criteria: ["月を選ぶと、その月の請求だけが並ぶ", "選んだ月が URL に残り、開き直しても同じ一覧が出る"],
    unchanged: ["請求の並び順", "請求の一覧を見られる人"],
    decisions: [{ decide: "月をどう選ぶか", recommendation: "一覧の上に月の選択欄を置く", reason: "操作が 1 回で済み、スマートフォンでも押しやすい" }],
  },
};

// 承認の後に受け入れ条件の意味が変わり、取り直すもの。条件を 1 つ変え、1 つ足し、1 つ消した
const REQUIREMENT_AGAIN: ApprovalDetail = {
  ...REQUIREMENT,
  approval_id: REQUIREMENT_AGAIN_ID,
  title: "請求の CSV の書き出しを作ってよいか",
  issues: ["acme/web#19"],
  waiting_since: "2026-01-02T02:20:00.000Z",
  material: {
    ...MATERIAL,
    summary: null,
    design_review: null,
    diff: null,
    purpose: "請求を会計のソフトへ手で写している",
    acceptance_criteria: ["請求の一覧を CSV で書き出せる", "1 回に 1,000 件まで書き出せる", "書き出した人と時刻が操作の記録に残る"],
    unchanged: ["請求の一覧の並び"],
    decisions: [],
    approved_criteria: ["請求の一覧を CSV で書き出せる", "1 回に 100 件まで書き出せる", "書き出しの終わりをメールで知らせる"],
  },
};

const MERGE: ApprovalDetail = {
  ...DESIGN,
  approval_id: `apr_${uuid(0xd022)}`,
  gate: "merge",
  project_id: PROJECT_B,
  issues: ["acme/api#34"],
  title: "請求の API の本番へのマージ",
  material: {
    ...MATERIAL,
    summary: null,
    design_review: null,
    diff: null,
    merge: {
      pulls: ["https://github.com/acme/api/pull/36"],
      head: HEAD,
      into: "承認すると main へマージし、本番へ反映され得る",
      deploys_checked: ["検証環境で確かめた結果は無い（理由は risks）"],
      risks: ["検証環境での確かめ: 検証ブランチの設定が無いので、検証環境で確かめていない"],
      reask: null,
    },
    behavior_change: { state: "known", before: "請求の一覧は、月を選べない", after: "請求の一覧を、月で絞り込める" },
    impact: {
      state: "known",
      changed: ["請求の一覧の画面", "請求の一覧を返す API"],
      api: { result: "changed", detail: "一覧の取得に、月の条件が増える。今の呼び方はそのまま使える" },
      data: { result: "unchanged", detail: "表の形は変えない" },
      config: { result: "unchecked", detail: "検証環境の設定だけを見た" },
    },
    criteria: {
      state: "known",
      items: [
        { criterion: "月で絞り込める", met: true, test: "invoices.test.ts の「月で絞る」" },
        { criterion: "1 万件でも 1 秒で返る", met: false, test: "大量のデータを用意できず、測っていない" },
      ],
    },
    ci: { state: "known", result: "passed", head: HEAD, passed: 12, failed: [], running: [] },
    review: { state: "known", rounds: 2, fixes: 1, findings: [{ severity: "minor", aspect: "tests", path: "src/invoices.ts", line: 48, body: "境の月を確かめるテストが無い", round: 1, handed_to_fix: true }] },
    unverified: { state: "known", items: [{ what: "1 万件を超える請求での速さ", impact: "一覧の表示が遅くなる" }, { what: "うるう年の 2 月", impact: "末日の請求が漏れる" }] },
    rollback: { state: "known", steps: "マージした PR を取り消す PR を出し、もう一度反映する", minutes: 10, data_change: false },
    change_size: { state: "known", files: 6, additions: 180, deletions: 60 },
    unknown_fields: ["audience"],
  },
  place: PLACE,
  pull_request: { url: "https://github.com/acme/api/pull/36", github: { head_sha: HEAD, changed_files: 6, changed_lines: 240, ci: "success" } },
  pull_titles: [{ number: 36, title: "請求の一覧を月で絞り込めるようにする" }],
};

const ISSUE_REQUEST: ApprovalDetail = {
  ...DESIGN,
  approval_id: `apr_${uuid(0xd032)}`,
  gate: "issue_request",
  title: "共通の部品の不具合の起票",
  issues: [],
  material: null,
  issue_request: {
    repository: "acme/ui",
    visibility: "private",
    compared_visibility: "private",
    title: "ボタンの文字が切れる",
    body: "幅の狭い端末で、ボタンの文字が切れます。",
    labels: ["bug"],
    outcome: null,
  },
};

// リリースに入る Issue ごとの設計書とモック（#3096）。まだ見ていない設計・承認の後に変わった・承認した設計のまま・見るものなし・取得できなかった、を 1 件ずつ持つ
const apiFile = (path: string, commit = HEAD) => ({ path, url: `https://github.com/acme/api/blob/${commit}/${path}` });
const INVOICE_DESIGN = { pull: "https://github.com/acme/api/pull/31", commit: DESIGN_COMMIT };
const RELEASE_DESIGNS: NonNullable<ApprovalMaterial["designs"]> = [
  {
    state: "known",
    issue: 34,
    pr: 36,
    title: "請求の一覧を月で絞り込めるようにする",
    chapters: [{ ...apiFile("docs/invoices.md"), chapter: "月の絞り込み", change: "選んだ月を URL に残し、開き直しても同じ一覧にすると書いた" }],
    mocks: [
      { ...apiFile("docs/mock/invoices-pc.png"), screen: "請求の一覧・PC" },
      { ...apiFile("docs/mock/invoices-phone.png"), screen: "請求の一覧・スマートフォン" },
    ],
    changes: [],
  },
  {
    state: "known",
    issue: 30,
    pr: 37,
    title: "請求の CSV に月の列を足す",
    approved: INVOICE_DESIGN,
    chapters: [],
    mocks: [],
    changes: [
      { ...apiFile("docs/csv.md"), removed: false, diff: ["--- a/docs/csv.md", "+++ b/docs/csv.md", "@@ -4 +4 @@", "-列は請求番号と金額だけにする", "+列は請求番号・月・金額にする"].join("\n") },
      { ...apiFile("docs/mock/csv-pc.png"), removed: false, diff: "Binary files a/docs/mock/csv-pc.png and b/docs/mock/csv-pc.png differ" },
    ],
  },
  { state: "none", issue: 28, pr: 38, title: "請求の検索に件数を出す", approved: INVOICE_DESIGN, detail: "承認した設計から変わった所は無い" },
  { state: "none", issue: 40, pr: 41, title: "保存のボタンが 2 回押せる不具合を直す", detail: "設計書に書いてある動きへ戻す直しのため" },
  { state: "unavailable", issue: 42, pr: 43, title: "通知の文を短くする", reason: "設計書とモックを整えた記録が無い" },
];

const RELEASE: ApprovalDetail = {
  ...DESIGN,
  approval_id: RELEASE_ID,
  gate: "release",
  project_id: PROJECT_B,
  issues: [],
  title: "2.4.0 を出す確認",
  organizer_id: null,
  organizer_title: null,
  waiting_since: "2026-01-02T02:40:00.000Z",
  place: PLACE,
  material: {
    ...MATERIAL,
    summary: null,
    design_review: null,
    diff: null,
    user_impact: { state: "known", features: ["請求の一覧を、月で絞り込める"], fixes: [], compatibility: "今の使い方は変わらない" },
    level_reason: { state: "known", text: "機能の追加に当たる" },
    included_pulls: { state: "known", items: [{ number: 36, title: "請求の一覧を月で絞り込めるようにする" }] },
    rollback: { state: "unavailable", reason: "判断の回答に書かれていなかった" },
    designs: RELEASE_DESIGNS,
  },
};

// リリースの PR のマージの承認。NDF は利用者への影響・バージョンの理由・元に戻す方法を知らせない
const RELEASE_PULL: ApprovalDetail = {
  ...RELEASE,
  approval_id: `apr_${uuid(0xd082)}`,
  gate: "release_pull",
  title: "リリースの PR #40（バージョン 2.4.0）を本番へマージするか",
  material: {
    ...MATERIAL,
    summary: null,
    design_review: null,
    diff: null,
    version: "2.4.0",
    recommendation: "承認してよい。含む PR はどれも Issue の受け入れ条件を満たしている",
    confirmations: "v2.4.0 の確認 https://github.com/acme/api/issues/41: 残り 2 件（AI が確かめる 2 件・人の確認 0 件）",
    merge: {
      pulls: ["https://github.com/acme/api/pull/36", "https://github.com/acme/api/pull/37", "https://github.com/acme/api/pull/38"],
      head: HEAD,
      into: "承認すると main へマージし、本番へ反映され得る",
      deploys_checked: ["検証環境で確かめた結果は無い（理由は risks）"],
      // 同じ文の危険は、フロントで 1 行と件数にまとめる
      risks: ["#36: 検証環境のデプロイの記録が無い", "#37: 検証環境のデプロイの記録が無い", "#38: 検証環境のデプロイの記録が無い"],
      reask: null,
    },
  },
  pull_request: { url: "https://github.com/acme/api/pull/40", github: { head_sha: HEAD, changed_files: 3, changed_lines: 12, ci: "success" } },
  pull_titles: [
    { number: 40, title: "Release: 2.4.0" },
    { number: 36, title: "請求の一覧を月で絞り込めるようにする" },
    { number: 37, title: "請求の CSV に月の列を足す" },
  ],
};

// `ndf ask` の質問。判断資料（material.ask）だけを持つ
const ASK_ID = `apr_${uuid(0xd072)}`;
const ASK: ApprovalDetail = {
  ...RELEASE,
  approval_id: ASK_ID,
  gate: "ask",
  title: "有料の検証環境を足すか",
  waiting_since: "2026-01-02T02:50:00.000Z",
  material: {
    summary: null,
    design_review: null,
    diff: null,
    merge: null,
    ask: {
      question_id: "0123456789abcdef0123456789abcdef",
      source: "ndf-ask:environment",
      question: "有料の検証環境を足すか",
      blocked: "e2e の確かめの場所が決まらず、受け入れ条件の 3 つ目に進めない",
      findings: ["今の検証環境は 1 つで、ほかの課題と共有している（src/env.ts:10-12）", "月の費用の上限は決まっていない"],
      evidence: [
        { kind: "file", ref: "src/env.ts:10-12", command: null, note: "環境の数を決めている所", url: null, excerpt: "export const ENVIRONMENTS = [\n  \"staging\",\n];", clipped: false, redacted: false },
        { kind: "issue", ref: "acme/api#34", command: null, note: null, url: "https://github.com/acme/api/issues/34", excerpt: "請求の一覧を月で絞り込む", clipped: false, redacted: false },
      ],
      options: [
        { label: "足す", changes: "e2e を専用の環境で流せる。月の費用が増える", compare: [{ name: "費用", value: "月に増える" }, { name: "待ち", value: "無い" }], sample: "ENVIRONMENTS = [\"staging\", \"e2e\"]" },
        { label: "足さない", changes: "費用は増えない。共有の環境が空くまで待つ", compare: [{ name: "費用", value: "変わらない" }, { name: "待ち", value: "ほかの課題の後" }], sample: null },
      ],
      recommendation: { option: "足さない", reason: "待ちは 1 日で済み、費用の上限が決まっていない" },
      changes_if: "費用の上限が決まれば、足す方を勧める",
      reversible: "後から足せる。設定を 1 行変えて反映する（10 分）",
      asked_at: "2026-01-02T02:50:00.000Z",
    },
    unknown_fields: [],
    truncated: [],
  },
};

// `ndf ask` の検証依頼。書式の欄と手順（material.verify）だけを持つ
const VERIFY: ApprovalDetail = {
  ...RELEASE,
  approval_id: `apr_${uuid(0xd092)}`,
  gate: "verify",
  issues: ["acme/api#123"],
  title: "本物の SSO の設定で、セッションから AWS にログインできること",
  estimate: "約 5 分。動いているセッションには影響しない",
  waiting_since: "2026-01-02T02:55:00.000Z",
  place: VERIFY_PLACE,
  material: {
    summary: null,
    design_review: null,
    diff: null,
    merge: null,
    verify: {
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
      asked_at: "2026-01-02T02:55:00.000Z",
    },
    unknown_fields: [],
    truncated: [],
  },
};

// ワーカーが出した質問を、オーガナイザーが選択肢・材料・利用者の言語の文を付け直して人へ出したもの（#1385）。元の判断資料も持つ
const RELAYED: ApprovalDetail = {
  ...ASK,
  approval_id: `apr_${uuid(0xd0a2)}`,
  title: "検証環境の e2e の場所",
  waiting_since: "2026-01-02T02:58:00.000Z",
  triage_reason: "escalated",
  issuer: "worker",
  relay_by: "organizer",
  relay: {
    language: "ja",
    title: "e2e を流す検証環境を、今月だけ足してよいか",
    decide: "e2e を流す検証環境を、今月だけ足すか。",
    points: ["ワーカーが e2e を流す場所を決められず止まっている。", "共有の検証環境は来週まで埋まっていて、待つと #34 の完了が 1 週間遅れる。", "`src/env.ts` の **環境の一覧** に 1 行足せば済む。"],
    options: [
      { label: "今月だけ足す", description: "月の費用が増えるが、#34 を今週に終えられる", option: "足す" },
      { label: "来週まで待つ", description: "費用は増えないが、#34 の完了が 1 週間遅れる", option: "足さない" },
    ],
    recommendation: { option: "今月だけ足す", reason: "#34 は今週の公開に要る。" },
    free_text: true,
    evidence: [
      { kind: "issue", ref: "acme/api#34:受け入れ条件", title: "Issue #34", command: null, note: "今週の公開に含める Issue", url: "https://github.com/acme/api/issues/34", excerpt: "- [ ] 請求の一覧を月で絞り込める\n- [ ] 絞り込んだ月を URL に残す", clipped: false, redacted: false, content: { kind: "issue", title: "請求の一覧を月で絞り込む" } },
      { kind: "file", ref: "acme/api:src/env.ts:10-12", title: "環境の一覧", command: null, note: "検証環境の数を決めている所", url: `https://github.com/acme/api/blob/${HEAD}/src/env.ts#L10-L12`, excerpt: "export const ENVIRONMENTS = [\n  \"staging\",\n];", clipped: false, redacted: false, content: { kind: "file" } },
    ],
  },
};

// 一覧の見本のほかの依頼。ダミーの 1 件の読み出しは先頭を返すので、答えた後の見本のためだけに持つ
const OTHER: ApprovalDetail = { ...DESIGN, approval_id: `apr_${uuid(0xd012)}`, gate: "other" };
const APPROVAL_DETAILS = [DESIGN, ISSUE_REQUEST, MERGE, RELEASE, ASK, RELEASE_PULL, VERIFY, REQUIREMENT, REQUIREMENT_AGAIN, OTHER];

type AnswerWord = z.infer<typeof APPROVAL_FIELDS>["answer"];
const ANSWER_WORDS: readonly AnswerWord[] = ["approved", "request_changes", "rejected", "reply", "as_expected", "different", "cannot"];
const ANSWER_REASONS: Partial<Record<AnswerWord, string>> = { request_changes: "作り物の指摘", different: "一覧に行が増えない", cannot: "後で" };
const answered = (d: ApprovalDetail, word: AnswerWord): ApprovalDetail => ({
  ...d,
  state: "answered",
  waiting_since: null,
  version: d.version + 1,
  can_answer: false,
  cannot_answer_reason: null,
  // 起票の依頼の答えは、NDF へ渡さない
  delivery: d.gate === "issue_request" ? null : "pending",
  issue_request: d.issue_request === null ? null : { ...d.issue_request, outcome: { created: word === "approved", reason: null } },
  answer: { word, reason: ANSWER_REASONS[word] ?? null, option: word === "reply" ? "足さない" : null, step: word === "different" ? 1 : null, answered_by_name: "acme", answered_at: ANSWERED_AT, developer_mode: null },
});

// 長い本文の見本。英数字を長く続けると、生成の秘密の形の照らしが遅くなるので、日本語の文字にする。
// 生成物は 20 KB ごとに空行が要るので、上限の長さまでは伸ばさない
const longText = "長".repeat(6_000);

const count = z.number().int().min(0);

export const DECISION_OPERATIONS = [
  // 枠のバッジの数。認可で絞った後の集まりから数えた値で、プロジェクトごとの内訳を持たない（docs/nd-factory/detail/api.md の「7 つの出口での絞り方」）。
  // waiting は人を待つ承認の依頼と質問、stopped は止まったオーガナイザー
  read("waiting_counts.get", ["F7", "F14"], {
    item: z.strictObject({}),
    result: okItem(z.strictObject({ waiting: count, stopped: count })),
    examples: {
      normal: [one({ waiting: 2, stopped: 1 })],
      // 枠は 99 を超えると 99+ にする
      edge: [one({ waiting: 100, stopped: 0 })],
      empty: one({ waiting: 0, stopped: 0 }),
    },
  }),
  read("approvals.list", ["F7", "F11"], {
    item: listItem,
    result: okList(approvalListRow),
    rowId: "approval_id",
    examples: {
      normal: [list(APPROVALS)],
      edge: [list([approval(APPROVAL_A, "issue_request", { ...longest, organizer_id: ORG_ACTIVE, organizer_title: "t".repeat(200) })])],
      byProject: byProject(APPROVALS),
    },
  }),
  read("approvals.get", ["F11"], {
    item: z.strictObject({ approval_id: idOf("apr") }),
    result: okItem(approvalDetail),
    targetId: "approval_id",
    examples: {
      normal: [one(DESIGN), one(ISSUE_REQUEST), one(MERGE), one(RELEASE), one(ASK), one(RELEASE_PULL), one(VERIFY), one(REQUIREMENT), one(REQUIREMENT_AGAIN), one(RELAYED)],
      edge: [one({ ...DESIGN, title: "t".repeat(200), can_answer: false, cannot_answer_reason: "not_owner", material: { ...MATERIAL, summary: longText, design_review: { skipped: "設計のレビューをせずに承認へ進んだ", rounds: null, findings: [] }, truncated: ["diff"] } })],
      after: Object.fromEntries(ANSWER_WORDS.map((word) => [`approvals.answer.${word}`, APPROVAL_DETAILS.map((d) => one(answered(d, word)))])),
    },
  }),
  human("approvals.answer", ["F12"], "approvals.get", { ...IDEMPOTENT, ...missionClosed("/approvals?item=approval:{approval_id}") }, {
    fields: APPROVAL_FIELDS,
    item: itemWith(APPROVAL_FIELDS, { approval_id: idOf("apr"), version, material_digest: sha256Hex, idempotency_key: uuidValue }),
    sameTarget: ["approval_id"],
    result: okItem(z.strictObject({ approval_id: idOf("apr"), state: decisionState, version })),
    after: [{ read: "approvals.get", target: "item.approval_id", discriminator: "answer" }],
    // 答えると、マシンの持ち主の権限で続きが動く。repository_unregistered は、依頼のリポジトリがプロジェクトに登録されるまで待たせている
    reasons: [
      { code: "not_machine_owner", status: 403, when: "always", ground: "identity", keepsAccess: true },
      { code: "repository_unregistered", status: 409, when: "always", ground: "wait" },
    ],
    examples: {
      normal: APPROVAL_DETAILS.map((d) => one({ approval_id: d.approval_id, state: "answered", version: 2 })),
      edge: [],
      refusals: { [APPROVAL_CLOSED]: "state_mismatch", [APPROVAL_CHANGED]: "version_mismatch" },
    },
  }),
] as const;
