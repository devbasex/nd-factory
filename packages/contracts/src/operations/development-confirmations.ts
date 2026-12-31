import { z } from "zod";
import { confirmedDestination } from "../development/confirmation.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { sha256Hex, uuid as uuidValue } from "../rows/common.ts";
import { githubRepositoryId } from "../rows/local/github-requests.ts";
import { at } from "./fields.ts";
import { CLOSED_IN_TAB, IDEMPOTENT, missionClosed, ownedBy } from "./marks.ts";
import { list, one, PROJECT_A, uuid } from "./samples.ts";

// F43: 渡してよい印（issues/3476/design.md の「操作」）。付けられるのは本人のログインだけ。ミッションの AI は読むだけで、付けることはできない
const { read, human } = ownedBy("#3763");

const CONFIRMATION = `dcf_${uuid(0xfd01)}`;
const DIGEST = "a".repeat(64);

const confirmation = z.strictObject({
  confirmation_id: idOf("dcf"),
  digest: sha256Hex,
  // null は、渡す先が決まる前に付けた印。使ってよい先は、読む側が決める
  destination: confirmedDestination.nullable(),
  // 渡す先のリポジトリの公開の範囲・プロジェクト・チームが、今も付けたときと同じか。渡す先が空なら、変わるものが無いので真
  valid: z.boolean(),
  created_at: at,
  expires_at: at,
});
const ROW: z.infer<typeof confirmation> = {
  confirmation_id: CONFIRMATION,
  digest: DIGEST,
  destination: { repository_id: 1001, visibility: "private", project_id: PROJECT_A, team_id: `team_${uuid(0xa001)}` },
  valid: true,
  created_at: "2026-01-03T00:00:00.000Z",
  expires_at: "2026-02-02T00:00:00.000Z",
};

const key = { digest: sha256Hex, idempotency_key: uuidValue };
const UNREADABLE = [
  { code: "documents_unreadable", status: 409, when: "always", ground: "wait" },
  { code: "github_rate_limited", status: 503, when: "always", ground: "wait" },
] as const;

// 相談があったことが分かるので、委任には在ることも見せない
export const DEVELOPMENT_CONFIRMATIONS_HIDDEN_FROM_DELEGATION = ["development_confirmations.list"] as const;

export const DEVELOPMENT_CONFIRMATION_OPERATIONS = [
  // 本人がその要約値に付けた、期限の内の印（新しい順）。documents_unreadable は、公開の範囲を読めず、今も同じかが分からない
  read("development_confirmations.list", ["F43"], {
    item: z.strictObject({ digest: sha256Hex }),
    result: okList(confirmation),
    rowId: "confirmation_id",
    reasons: UNREADABLE,
    examples: { normal: [list([ROW])], edge: [list([{ ...ROW, valid: false }]), list([{ ...ROW, destination: null }]), list([])] },
  }),
  // 公開の範囲とチームは、サーバーが今の値を読んで一緒に残す。リポジトリとプロジェクトは、両方を渡すか、両方を null にする。
  // seen は、本人がカードで見た公開の範囲とチーム。今の値と違えば、見ていない相手へ渡す印になるので、付けずに state_mismatch で断る
  human("development_confirmations.create", ["F43"], "development_confirmations.list", { ...IDEMPOTENT, ...CLOSED_IN_TAB, ...missionClosed("/"), auditKeys: ["confirmation_id", "project_id"] }, {
    item: z.union([z.strictObject({ ...key, repository_id: githubRepositoryId, project_id: idOf("prj"), seen: confirmedDestination.pick({ visibility: true, team_id: true }) }), z.strictObject({ ...key, repository_id: z.null(), project_id: z.null() })]),
    sameTarget: ["digest"],
    reasons: [{ code: "repo_not_in_project", status: 409, when: "always", ground: "wait" }, ...UNREADABLE],
    result: okItem(z.strictObject({ confirmation_id: idOf("dcf") })),
    examples: { normal: [one({ confirmation_id: CONFIRMATION })], edge: [] },
  }),
] as const;
