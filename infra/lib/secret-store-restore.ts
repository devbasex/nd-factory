import { createHash } from "node:crypto";
import { readRow } from "@nd-factory/contracts/row-codec";
import type { RowKey } from "@nd-factory/contracts/rows/common";
import { secretCodec, secretDeletedKey, secretKey, secretNameKey, type SecretRef, secretValueKey } from "@nd-factory/contracts/rows/secrets";
import { TABLES } from "@nd-factory/contracts/tables";
import { resourceName } from "./naming.ts";

// 控えから戻すシークレットの選び方（docs/nd-factory/detail/secrets.md の「控えから戻す」）。AWS を呼ばず、2 つのテーブルの行だけから決める。
// 暗号文は復号せず、行をそのまま写す。暗号化の文脈は置き場とシークレットの ID なので、写した先でも同じ鍵で復号できる

// テーブル secrets の行。どの種類の行もシークレットの ID と置き場を持つ
export type SecretsRow = SecretRef & { readonly pk: string; readonly sk: string; readonly [column: string]: unknown };

// シークレット 1 件分の書き込み。1 つのトランザクションで書く
export type Restore = {
  readonly secretId: string;
  readonly holderId: string;
  // 今のテーブルに無い行。控えの行のまま足す
  readonly rows: readonly SecretsRow[];
  // 今のテーブルに残っている行。書くときも、このシークレットの行であることを条件にする
  readonly kept: readonly RowKey[];
  // 外す「消した記録」。残すと、戻したシークレットをフロントから削除できない（削除は、消した記録が無いことを条件にする）
  readonly mark: SecretsRow | null;
};

// except は人が除いたもの、name_taken は同じ名前が登録し直されたもの、incomplete は控えと今を合わせても行が足りないか読めないもの
export type Skipped = { readonly secretId: string; readonly holderId: string; readonly reason: "except" | "name_taken" | "incomplete" };
export type RestorePlan = { readonly restores: readonly Restore[]; readonly skipped: readonly Skipped[] };

// 復元したテーブルの名前。設置と時点から決まるので、別の設置のテーブルを指せない。at は秒までの UTC の日時
export function restoredTableName(names: { prefix: string; environment: string }, at: string): string {
  return resourceName(names, `${TABLES.secrets.suffix}-restored-${at.replaceAll(/[-:]/g, "").toLowerCase()}`);
}

// 別のプロジェクトへの渡し（#3674）の行を除く。渡し先の名前の行は、渡しの行と同じシークレットと置き場を持つ。渡しは戻さず、戻した後に人が渡し直す
function withoutShares(rows: readonly SecretsRow[]): SecretsRow[] {
  const refOf = ({ holder_id, secret_id }: SecretsRow) => `${holder_id}#${secret_id}`;
  const shares = new Set(rows.filter(({ sk }) => sk.startsWith("SHARED#")).map(refOf));
  return rows.filter((row) => !row.sk.startsWith("SHARED_TO#") && !shares.has(refOf(row)));
}

const idOf = (key: RowKey): string => JSON.stringify([key.pk, key.sk]);

export function planRestore(input: {
  backup: readonly SecretsRow[];
  current: readonly SecretsRow[];
  except: ReadonlySet<string>;
  nowSeconds: number;
}): RestorePlan {
  const registered = withoutShares(input.backup);
  const backup = new Map(registered.map((row) => [idOf(row), row]));
  const current = new Map(input.current.map((row) => [idOf(row), row]));
  const refs = new Map(registered.map((row) => [row.secret_id, { secret_id: row.secret_id, holder_id: row.holder_id }]));
  const restores: Restore[] = [];
  const skipped: Skipped[] = [];

  for (const ref of [...refs.values()].toSorted((a, b) => (a.secret_id < b.secret_id ? -1 : 1))) {
    const { secret_id: secretId, holder_id: holderId } = ref;
    const skip = (reason: Skipped["reason"]) => skipped.push({ secretId, holderId, reason });
    const mark = current.get(idOf(secretDeletedKey(ref))) ?? null;
    const secret = current.get(idOf(secretKey(ref))) ?? backup.get(idOf(secretKey(ref)));

    if (secret === undefined) {
      // 時点より前に消してあったシークレット。失った消した記録だけを戻し、期限の切れたものは戻さない
      const lost = backup.get(idOf(secretDeletedKey(ref)));
      if (lost === undefined) skip("incomplete");
      else if (mark === null && Number(lost.expire_at) > input.nowSeconds) {
        if (input.except.has(secretId)) skip("except");
        else restores.push({ secretId, holderId, rows: [lost], kept: [], mark: null });
      }
      continue;
    }

    const read = readRow(secretCodec, secret);
    if (!read.ok) {
      skip("incomplete");
      continue;
    }
    const nameKey = secretNameKey(read.row);
    const needed = [secretKey(ref), nameKey, ...(read.row.has_value ? [secretValueKey(ref)] : [])];
    const missing = needed.filter((key) => !current.has(idOf(key)));
    if (missing.length === 0) continue;
    const rows = missing.flatMap((key) => backup.get(idOf(key)) ?? []);
    if (input.except.has(secretId)) skip("except");
    else if ((current.get(idOf(nameKey))?.secret_id ?? secretId) !== secretId) skip("name_taken");
    else if (rows.length < missing.length) skip("incomplete");
    else restores.push({ secretId, holderId, rows, kept: needed.filter((key) => current.has(idOf(key))), mark });
  }
  return { restores, skipped };
}

// 見た一覧と同じものだけを写すための確認の値。写す先と、書く行・外す行の鍵から作る
export function planConfirmValue(target: { account: string; region: string; table: string; from: string }, plan: RestorePlan): string {
  const keys = plan.restores.map(({ rows, mark }) => [rows.map(idOf), mark === null ? null : idOf(mark)]);
  return createHash("sha256")
    .update(JSON.stringify([target.account, target.region, target.table, target.from, keys]))
    .digest("hex")
    .slice(0, 16);
}
