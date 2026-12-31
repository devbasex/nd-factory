import { secretNameKey, secretShareKey, type SecretShareRow, secretShareTargetKey } from "@nd-factory/contracts/rows/secrets";
import { cond, type ConflictRule, deleteIfVersion, type StoredVersion, type TransactItem } from "@nd-factory/core/conditional-write";

// 渡しの行を消す書き込み。取りやめ・元のシークレットの削除（shares.ts）と、定期ジョブ（purge.ts）が使う

/** 渡し 1 件を指すもの。holder_id と team_id は渡し先 */
export type Share = Pick<SecretShareRow, "secret_id" | "name" | "holder_id" | "team_id" | "from_project_id">;

/** 行の有無に依らず通る条件 */
export const ALWAYS = cond.or(cond.exists("pk"), cond.notExists("pk"));

/** 渡し 1 件の行（渡し・渡し先を探す行・渡し先の名前）を消す書き込み。3 つは同じトランザクションで作るので、読んだ 1 つ（by）がそのままなら、ほかの 2 つも同じ渡しのもの */
export function shareRemoval(share: Share, by: "share" | "target", stored: StoredVersion, onConflict: ConflictRule): TransactItem[] {
  const { secret_id, holder_id, from_project_id } = share;
  const { [by]: read, ...rest } = { share: secretShareKey(share), target: secretShareTargetKey({ holder_id: from_project_id, secret_id, to_project_id: holder_id }), name: secretNameKey(share) };
  return [
    deleteIfVersion({ table: "secrets", key: read, expect: stored, onConflict }),
    ...Object.values(rest).map((key): TransactItem => ({ table: "secrets", op: "delete", key, condition: ALWAYS, onConflict: "fail" })),
  ];
}
