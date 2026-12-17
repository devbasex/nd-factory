import { z } from "zod";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue, sha256Hex } from "../rows/common.ts";
import { ANSWER_REASON_MAX, ASK_LABEL_MAX, approvalGate, type ApprovalMaterial, approvalMaterial, approvalWord, decisionState, deliveryReason, deliveryState } from "../rows/decisions.ts";
import { ISSUE_STEP, STOP_TEXT_MAX, stopReason } from "../rows/sprints.ts";
import { containerId } from "../rows/local.ts";
import { githubIssueRef, githubRepo } from "../values.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem, projectsItem } from "./paging.ts";
import { APPROVAL_A, byProject, list, MACHINE, one, ORG_ACTIVE, PROJECT_A, PROJECT_B, SPRINT_A, uuid } from "./samples.ts";

// F11・F12: 承認の依頼と、止まった課題の一覧（受け持つ子 #8）
const { read, human } = ownedBy("#8");

// ---- 形 ----

const title = z.string().min(1).max(200);

// 一覧の行の共通の項目。rows/decisions.ts の承認の依頼の列に、承認待ちの一覧の 1 行の項目の
// 始めたオーガナイザー（無ければ空）を足す
const waitingRow = {
  project_id: idOf("prj"),
  sprint_id: idOf("spr").nullable(),
  organizer_id: idOf("org").nullable(),
  organizer_title: title.nullable(),
  issues: z.array(githubIssueRef).max(20),
  title,
  state: decisionState,
  waiting_since: at.nullable(),
  version,
  // 待っている実行の置き場。マシンの持ち主本人にだけ返し、会話と結びつけるのに使う
  place: z.strictObject({ machine_id: idOf("mch"), container_id: containerId, repository: githubRepo }).nullable(),
};
const approvalListRow = z.strictObject({ approval_id: idOf("apr"), gate: approvalGate, ...waitingRow });
type ApprovalListRow = z.infer<typeof approvalListRow>;

// 一覧のアイテム。承認待ちの一覧は state に waiting を指して、プロジェクトごとに読む。
// スプリントの詳細（R5）は sprint_id でそのスプリントの待ちだけに絞る
const listItem = z.strictObject({ state: decisionState.optional(), sprint_id: idOf("spr").optional(), ...projectsItem, ...pageItem });

// 止まった課題の 1 行。人を待つもののもう 1 つで、答える代わりに、理由を読んでスプリントの詳細から続きを流す
const stoppedIssueRow = z.strictObject({
  issue: githubIssueRef,
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  lane_id: idOf("lane"),
  step: ISSUE_STEP.nullable(),
  stop_reason: stopReason.nullable(),
  // 止まった理由の文。マシンの持ち主本人にだけ返す
  stop_text: z.string().max(STOP_TEXT_MAX).nullable(),
  updated_at: at,
});
type StoppedIssueRow = z.infer<typeof stoppedIssueRow>;

const text = z.string().min(1).max(ANSWER_REASON_MAX);

// 承認の答えの入力欄。差し戻しは理由が必須で、承認と課題を外す答えは理由を持たない。起票しない答えは任意。
// `ndf ask` の質問への回答は、選択肢の名前か文（reason）の少なくともどちらかを持つ（無ければ 400 item_invalid）
const option = z.string().min(1).max(ASK_LABEL_MAX);
const APPROVAL_FIELDS = z.discriminatedUnion("answer", [
  z.strictObject({ answer: z.literal("approved") }),
  z.strictObject({ answer: z.literal("request_changes"), reason: text }),
  z.strictObject({ answer: z.literal("drop") }),
  z.strictObject({ answer: z.literal("rejected"), reason: text.optional() }),
  z.strictObject({ answer: z.literal("reply"), option: option.optional(), reason: text.optional() }),
]);

const body = z.string().min(1).max(20_000);
const visibility = z.enum(["private", "internal", "public"]);

// 承認の依頼の 1 件。依頼の行に、承認資料（docs/nd-factory/detail/decisions.md の「承認資料」）と答えを足す
const approvalDetail = z.strictObject({
  approval_id: idOf("apr"),
  gate: approvalGate,
  ...waitingRow,
  lane_id: idOf("lane").nullable(),
  delivery: deliveryState.nullable(),
  // 答えを渡せなかった理由。文（delivery_text）は、マシンの持ち主本人にだけ返す
  delivery_reason: deliveryReason.nullable(),
  delivery_text: z.string().max(STOP_TEXT_MAX).nullable(),
  // 読んでいる人が答えられるか（手元のマシンのレーンでは、マシンの持ち主本人のログインだけ）
  can_answer: z.boolean(),
  material_digest: sha256Hex,
  // 起票の依頼は持たない
  material: approvalMaterial.nullable(),
  // 課題の Pull Request。github は GitHub から読んだ今の値で、読めなければ空。要約値には入らない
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
  // option は `ndf ask` の質問の回答で選んだ選択肢の名前
  answer: z.strictObject({ word: approvalWord, reason: text.nullable(), option: option.nullable(), answered_by_name: z.string().min(1).max(100), answered_at: at }).nullable(),
});
type ApprovalDetail = z.infer<typeof approvalDetail>;

// ---- 見本 ----

const waiting = (over: Partial<ApprovalListRow>) => ({
  project_id: PROJECT_A,
  sprint_id: SPRINT_A,
  organizer_id: null,
  organizer_title: null,
  issues: ["acme/web#12"],
  title: "作り物の題",
  state: "waiting" as const,
  waiting_since: "2026-01-02T02:00:00.000Z",
  version: 1,
  place: null,
  ...over,
});
// 待っている実行の置き場。手元の会話の見本（local.ts）の、開発コンテナの会話と同じ所
const PLACE = { machine_id: MACHINE, container_id: "dev-1-a1b2c3", repository: "acme/api" };
const RELEASE_ID = `apr_${uuid(0xd062)}`;
const approval = (id: string, gate: ApprovalListRow["gate"], over: Partial<ApprovalListRow>): ApprovalListRow => ({ approval_id: id, gate, ...waiting(over) });

// 一覧では答えを待つのに、答えを送ると今の状態と食い違う見本の依頼。受付が終わった依頼と、資料が変わった依頼
// （approvals.answer の拒む見本。確定待ちが、つながった後に今の状態と合うものだけ確定することを確かめる）
const APPROVAL_CLOSED = `apr_${uuid(0xd042)}`;
const APPROVAL_CHANGED = `apr_${uuid(0xd052)}`;

// 待ち始めた時刻は、API の返す順にせず混ぜる。画面が古い順に並べ直すことを確かめられるようにする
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
  approval(RELEASE_ID, "release", { project_id: PROJECT_B, sprint_id: null, issues: [], title: "2.4.0 を出す確認", waiting_since: "2026-01-02T02:40:00.000Z", place: PLACE }),
  approval(`apr_${uuid(0xd072)}`, "ask", { project_id: PROJECT_B, sprint_id: null, issues: [], title: "有料の検証環境を足すか", waiting_since: "2026-01-02T02:50:00.000Z", place: PLACE }),
  approval(APPROVAL_CLOSED, "design", { sprint_id: null, title: "受付の終わった依頼の確認", waiting_since: "2026-01-02T01:40:00.000Z" }),
  approval(APPROVAL_CHANGED, "design", { sprint_id: null, title: "資料の変わった依頼の確認", waiting_since: "2026-01-02T01:50:00.000Z" }),
];

// スプリントの詳細の見本（sprint-samples.ts）の止まったレーンの課題
const STOPPED_ISSUES: StoppedIssueRow[] = [
  {
    issue: "acme/api#9",
    project_id: PROJECT_A,
    sprint_id: SPRINT_A,
    lane_id: `lane_${uuid(0xd007)}`,
    step: "review",
    stop_reason: "run_stopped",
    stop_text: "レビューの指摘が残った",
    updated_at: "2026-01-02T01:20:00.000Z",
  },
];

const longest = { title: "t".repeat(200), issues: Array.from({ length: 20 }, (_, i) => `acme/web#${i + 1}`), sprint_id: null };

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

const DESIGN: ApprovalDetail = {
  approval_id: APPROVAL_A,
  gate: "design",
  ...waiting({ title: "ログイン画面の設計の承認", organizer_id: ORG_ACTIVE, organizer_title: "ログイン画面の課題を進める", waiting_since: "2026-01-02T01:00:00.000Z" }),
  lane_id: `lane_${uuid(0xd004)}`,
  delivery: null,
  delivery_reason: null,
  delivery_text: null,
  can_answer: true,
  material_digest: DIGEST,
  material: MATERIAL,
  pull_request: null,
  issue_request: null,
  answer: null,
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
};

const ISSUE_REQUEST: ApprovalDetail = {
  ...DESIGN,
  approval_id: `apr_${uuid(0xd032)}`,
  gate: "issue_request",
  title: "共通の部品の不具合の起票",
  sprint_id: null,
  lane_id: null,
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

const RELEASE: ApprovalDetail = {
  ...DESIGN,
  approval_id: RELEASE_ID,
  gate: "release",
  project_id: PROJECT_B,
  sprint_id: null,
  lane_id: null,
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
  },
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

// 一覧の見本のほかの依頼。ダミーの 1 件の読み出しは先頭を返すので、答えた後の見本のためだけに持つ
const OTHER: ApprovalDetail = { ...DESIGN, approval_id: `apr_${uuid(0xd012)}`, gate: "other" };
const APPROVAL_DETAILS = [DESIGN, ISSUE_REQUEST, MERGE, RELEASE, ASK, OTHER];

const answered = (d: ApprovalDetail, word: z.infer<typeof approvalWord>): ApprovalDetail => ({
  ...d,
  state: "answered",
  waiting_since: null,
  version: d.version + 1,
  can_answer: false,
  // 課題を外す答えと起票の依頼の答えは、NDF へ渡さない
  delivery: d.gate === "issue_request" || word === "drop" ? null : "pending",
  issue_request: d.issue_request === null ? null : { ...d.issue_request, outcome: { created: word === "approved", reason: null } },
  answer: { word, reason: word === "request_changes" ? "作り物の指摘" : null, option: word === "reply" ? "足さない" : null, answered_by_name: "acme", answered_at: ANSWERED_AT },
});

// 長い本文の見本。英数字を長く続けると、生成の秘密の形の照らしが遅くなるので、日本語の文字にする。
// 生成物は 20 KB ごとに空行が要るので、上限の長さまでは伸ばさない
const longText = "長".repeat(6_000);

export const DECISION_OPERATIONS = [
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
      normal: [one(DESIGN), one(ISSUE_REQUEST), one(MERGE), one(RELEASE), one(ASK)],
      edge: [one({ ...DESIGN, title: "t".repeat(200), can_answer: false, material: { ...MATERIAL, summary: longText, design_review: { skipped: "設計のレビューをせずに承認へ進んだ", rounds: null, findings: [] }, truncated: ["diff"] } })],
      after: Object.fromEntries(approvalWord.options.map((word) => [`approvals.answer.${word}`, APPROVAL_DETAILS.map((d) => one(answered(d, word)))])),
    },
  }),
  human("approvals.answer", ["F12"], "approvals.get", IDEMPOTENT, {
    fields: APPROVAL_FIELDS,
    item: itemWith(APPROVAL_FIELDS, { approval_id: idOf("apr"), version, material_digest: sha256Hex, idempotency_key: uuidValue }),
    sameTarget: ["approval_id"],
    result: okItem(z.strictObject({ approval_id: idOf("apr"), state: decisionState, version })),
    after: [{ read: "approvals.get", target: "item.approval_id", discriminator: "answer" }],
    // 手元のマシンのレーンでは、答えると持ち主の権限で続きが動く
    reasons: [{ code: "not_machine_owner", status: 403, when: "always", keepsAccess: true }],
    examples: {
      normal: APPROVAL_DETAILS.map((d) => one({ approval_id: d.approval_id, state: "answered", version: 2 })),
      edge: [],
      refusals: { [APPROVAL_CLOSED]: "state_mismatch", [APPROVAL_CHANGED]: "version_mismatch" },
    },
  }),
  read("stopped_issues.list", ["F7", "F13"], {
    item: z.strictObject({ ...projectsItem, ...pageItem }),
    result: okList(stoppedIssueRow),
    rowId: "issue",
    examples: {
      normal: [list(STOPPED_ISSUES)],
      edge: [list([{ ...STOPPED_ISSUES[0]!, step: null, stop_reason: null, stop_text: null }])],
      byProject: byProject(STOPPED_ISSUES),
    },
  }),
] as const;
