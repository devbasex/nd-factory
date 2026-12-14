import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { branchName, sessionContainerState, sessionProblem, sessionStep, unsavedWork } from "../rows/local.ts";
import { githubRepo } from "../values.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { TEAM_NOT_ENABLED } from "./machines.ts";
import { list, one, PROJECT_A, uuid } from "./samples.ts";

// F30: セッションのコンテナ（#617）。始める・停止する・再開する・削除するのは、マシンの持ち主本人のログインだけ。
// どれも指示を残すだけで、コンテナはマシンの nd ランタイムが作る（machines.md の「セッションのコンテナ」）
const { read, human } = ownedBy("#617");

const MACHINE = `mch_${uuid(0xe201)}`;

const sessionContainer = z.strictObject({
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  project_id: idOf("prj"),
  repository: githubRepo,
  branch: branchName.nullable(),
  state: sessionContainerState,
  // 今進めている段階か、失敗した段階
  step: sessionStep.nullable(),
  // 失敗の種類と、コマンドの出力の末尾
  problem: sessionProblem.nullable(),
  // 確認の無い削除を止めたときの、失われるもの。この値を confirmed に渡すと削除できる
  unsaved: unsavedWork.nullable(),
  created_at: at,
  updated_at: at,
});
type SessionContainer = z.infer<typeof sessionContainer>;

const container = (n: number, over: Partial<SessionContainer>): SessionContainer => ({
  machine_id: MACHINE,
  session_id: `ses_${uuid(0xe400 + n)}`,
  project_id: PROJECT_A,
  repository: "acme/web",
  branch: null,
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

const CONTAINERS: SessionContainer[] = [
  container(1, {}),
  container(2, { state: "preparing", step: "repository", branch: "feature/login" }),
  container(3, { state: "failed", step: "access", problem: { code: "github_login_required", text: "gh auth login" } }),
  container(4, { state: "stopped", unsaved: { changes: 2, commits: 1, stashes: 0, unknown: false } }),
];

// 始めたばかりのコンテナ。成功の結果の k 件目と、一覧の書いた後の見本の k 件目が同じ ID を持つ
const CREATED: SessionContainer[] = Array.from({ length: AFTER_ROWS }, (_, k) => container(0x10 + k, { state: "preparing", step: "repository", created_at: "2026-01-02T23:59:00.000Z" }));

const CREATE_FIELDS = z.strictObject({
  machine_id: idOf("mch"),
  repository: githubRepo,
  // 省くと、リポジトリの既定のブランチ
  branch: branchName.optional(),
});
const NO_FIELDS = z.strictObject({});
const TARGET = { machine_id: idOf("mch"), session_id: idOf("ses") };
const DELETE_FIELDS = z.strictObject({ confirmed: unsavedWork.optional() });

const result = okItem(z.strictObject({ session_id: idOf("ses"), state: sessionContainerState }));
// マシンとつながっていないか、マシンで Docker を使えない
const UNAVAILABLE = { code: "containers_unavailable", status: 409, when: "always" } as const;
// マシンで始めてよいかの照らし。再開のときも同じものを見る
const REPO_NOT_IN_PROJECT = { code: "repo_not_in_project", status: 409, when: "always" } as const;

const START_REASONS = [UNAVAILABLE, REPO_NOT_IN_PROJECT, TEAM_NOT_ENABLED, { code: "project_transfer_in_progress", status: 409, when: "always" }] as const;

const target = (n: number, state: SessionContainer["state"]) => one({ session_id: container(n, {}).session_id, state });

export const SESSION_CONTAINER_OPERATIONS = [
  // 自分のマシンのセッションのコンテナ。machine_id を省くと、すべてのマシンの分。1 台の数に上限があるので、ページ送りは無い
  read("session_containers.list", ["F30"], {
    item: z.strictObject({ machine_id: idOf("mch").optional() }),
    result: okList(sessionContainer),
    rowId: "session_id",
    examples: { normal: [list(CONTAINERS)], edge: [list([])], after: { "session_containers.create": CREATED } },
  }),
  human("session_containers.create", ["F30"], "session_containers.list", IDEMPOTENT, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { project_id: idOf("prj"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result,
    reasons: [...START_REASONS, { code: "session_containers_full", status: 409, when: "always" }],
    after: [{ read: "session_containers.list", target: "result.item.session_id" }],
    examples: { normal: CREATED.map((c) => one({ session_id: c.session_id, state: c.state })), edge: [] },
  }),
  human("session_containers.stop", ["F30"], "session_containers.list", {}, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, TARGET),
    sameTarget: ["session_id"],
    result,
    examples: { normal: [target(1, "stopping")], edge: [] },
  }),
  human("session_containers.resume", ["F30"], "session_containers.list", {}, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, TARGET),
    sameTarget: ["session_id"],
    result,
    reasons: START_REASONS,
    examples: { normal: [target(4, "resuming")], edge: [] },
  }),
  // 保存していないものが見つかると、消さずに list の unsaved で知らせる。人が確かめた unsaved を confirmed に渡すと消す
  human("session_containers.delete", ["F30"], "session_containers.list", {}, {
    fields: DELETE_FIELDS,
    item: itemWith(DELETE_FIELDS, TARGET),
    sameTarget: ["session_id"],
    result,
    examples: { normal: [target(4, "deleting")], edge: [] },
  }),
] as const;
