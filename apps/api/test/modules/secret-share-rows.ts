import { secretNameCodec, secretShareCodec, secretShareTargetCodec } from "@nd-factory/contracts/rows/secrets";
import { putIfAbsent, rowToCreate, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { OWNER } from "./world.ts";

export type Share = { readonly secret_id: string; readonly name: string; readonly from: { readonly project: string; readonly team: string }; readonly to: { readonly project: string; readonly team: string } };

/** 渡しの 3 つの行を、偽の表へ直に置く。渡す操作は secret-share-operations.test.ts で確かめる */
export async function putShare(db: Db, { secret_id, name, from, to }: Share): Promise<void> {
  const received = { secret_id, holder_id: to.project, name, team_id: to.team };
  const rows = [
    rowToCreate(secretShareCodec, { ...received, from_project_id: from.project, from_team_id: from.team, shared_by: OWNER, shared_at: "2026-12-02T00:00:00.000Z" }),
    rowToCreate(secretShareTargetCodec, { secret_id, holder_id: from.project, to_project_id: to.project, to_team_id: to.team }),
    rowToCreate(secretNameCodec, received),
  ];
  const outcome = await writeAtomically(db, rows.map((item) => putIfAbsent({ table: "secrets", item, onConflict: "fail" })));
  if (!outcome.ok) throw new Error("渡しの行を置けない");
}

/** 渡しの 3 つの行を消す（取りやめ） */
export async function dropShare(db: Db, { secret_id, name, from, to }: Share): Promise<void> {
  const keys = [
    { pk: `HOLDER#${to.project}`, sk: `SHARED#${secret_id}` },
    { pk: `HOLDER#${from.project}`, sk: `SHARED_TO#${secret_id}#${to.project}` },
    { pk: `HOLDER#${to.project}`, sk: `NAME#${name}#${to.team}` },
  ];
  await db.transactWrite(keys.map((key) => ({ op: "delete", table: "secrets", key, condition: { kind: "exists", path: "pk" } })) as never);
}
