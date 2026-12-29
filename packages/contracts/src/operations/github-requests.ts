import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { githubPublication, githubRequestRow } from "../rows/local.ts";
import { missionClosed, ownedBy } from "./marks.ts";
import { list, MACHINE, one, uuid } from "./samples.ts";

// F43: ミッションのセッションが GitHub へ書く前の、本人への依頼（#1597。docs/nd-factory/mission-work.md の「読み書きの範囲と守り」）。
// 依頼はマシンの仲立ちが作り、答えるのはマシンの持ち主本人のログインだけ。会話の文も委任も答えられない（I39・I44）
const { read, human } = ownedBy("#1597");

const TARGET = { machine_id: idOf("mch"), session_id: idOf("ses") };

const request = z.strictObject({
  ...githubRequestRow.pick({ machine_id: true, session_id: true, request_id: true, repository: true, visibility: true, publication: true, state: true, url: true, problem: true, created_at: true, updated_at: true }).shape,
  // 本人が会話の末尾から外したか
  dismissed: z.boolean(),
});
type Request = z.infer<typeof request>;

const requestOf = (n: number, over: Partial<Request>): Request => ({
  machine_id: MACHINE,
  session_id: `ses_${uuid(0xe401)}`,
  request_id: uuid(0xf500 + n),
  repository: "acme/api",
  visibility: "private",
  publication: null,
  state: "asked",
  url: null,
  problem: null,
  created_at: "2026-01-03T00:00:00.000Z",
  updated_at: "2026-01-03T00:00:00.000Z",
  dismissed: false,
  ...over,
});
const PUBLICATION = { action: "issue", title: "README の手順が古い", body: "README の「使い方」のコマンドが、今の版では動きません。" } as const;
const PUBLIC = { repository: "acme/oss-kit", visibility: "public", publication: PUBLICATION } as const;

export const GITHUB_REQUEST_OPERATIONS = [
  // セッション 1 つの、期限の内の依頼（新しい順）。本人だけが読め、ndf-home のプロジェクトを名指しで選んでいない委任には空を返す（I36）
  read("github_requests.list", ["F43"], {
    item: z.strictObject(TARGET),
    result: okList(request),
    rowId: "request_id",
    examples: {
      normal: [list([requestOf(2, PUBLIC), requestOf(1, {})])],
      edge: [
        list([requestOf(1, { state: "allowed" }), requestOf(3, { ...PUBLIC, state: "sent", url: "https://github.com/acme/oss-kit/issues/12" }), requestOf(4, { ...PUBLIC, state: "failed", problem: "unknown" })]),
        list([]),
      ],
    },
  }),
  // 依頼に答える。書き込み先の許可は、後から allow と deny を入れ替えられる。公開の文は、本人が読んだ公開の範囲と文を read に入れて allow し、
  // read の文だけを出す（直した文も本人が読んだ文）。同じ答えをもう一度送っても変わらない。
  // posted と not_posted は、出せたか分からない公開の文（problem が unknown）を本人が GitHub で確かめた答え。posted は sent にし、not_posted は asked に戻して、もう一度の確定を待つ。
  // read_changed は、読んだ公開の範囲か宛先（文の種類と番号）が依頼と違う。publication_blocked は、ndf-home の名前か URL か、秘密の形の文字がある
  human("github_requests.answer", ["F43"], "github_requests.list", missionClosed("/"), {
    item: z.strictObject({ ...TARGET, request_id: githubRequestRow.shape.request_id, decision: z.enum(["allow", "deny", "posted", "not_posted"]), read: z.strictObject({ visibility: githubRequestRow.shape.visibility, publication: githubPublication }).nullable() }),
    sameTarget: ["request_id"],
    result: okItem(request),
    reasons: [
      { code: "read_changed", status: 409, when: "always", ground: "irreversible" },
      { code: "publication_blocked", status: 409, when: "always", ground: "visibility" },
    ],
    examples: { normal: [one(requestOf(1, { state: "allowed" }))], edge: [one(requestOf(2, { ...PUBLIC, state: "denied" }))] },
  }),
  // 出せなかったか、出せたか分からない文を、本人が会話の末尾から外す。行も期限も変えず、一覧には残る。もう一度送っても変わらない。
  // 委任に許すと、AI のエージェントが、出せなかったことを本人に見せずに片付けられる
  human("github_requests.dismiss", ["F43"], "github_requests.list", missionClosed("/"), {
    item: z.strictObject({ ...TARGET, request_id: githubRequestRow.shape.request_id }),
    sameTarget: ["request_id"],
    result: okItem(request),
    examples: { normal: [one(requestOf(4, { ...PUBLIC, state: "failed", problem: "failed", dismissed: true }))], edge: [one(requestOf(4, { ...PUBLIC, state: "failed", problem: "unknown", dismissed: true }))] },
  }),
] as const;
