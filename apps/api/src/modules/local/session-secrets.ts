import { sessionCli, type SessionCli, type SessionSecrets, type sessionSecretsRequest } from "@nd-factory/contracts/machine-endpoint";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { givenSecretCodec, type MachineRow, type SealedSecrets, SESSION_SECRETS_MAX, sessionContainerCodec, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { secretValueCodec, secretValueKey } from "@nd-factory/contracts/rows/secrets";
import { AUDIT_RETENTION_DAYS } from "@nd-factory/core/audit";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { sealCode } from "@nd-factory/core/sealed-code";
import type { z } from "zod";
import { teamEnabled } from "../machines/rows.ts";
import { load, loadProject } from "../projects/rows.ts";
import { deliveryOf, type PrivateRepositoryCheck, readSessionSecrets, type SessionOwner, type SessionSecret, winningSecrets } from "../secrets/delivery.ts";
import type { SecretDecryptor } from "../secrets/encrypt.ts";
import { seatOf } from "../teams/seats-of.ts";

// セッションに渡すシークレット（docs/nd-factory/detail/secrets.md の「渡し方の決まり」「コンテナへの展開」）。
// 始めるときに渡す ID を決めて行に残し、nd ランタイムが受け取るときに、今の席と割り当てでもう一度照らす

type Chosen = { readonly ok: true; readonly ids: string[] } | { readonly ok: false; readonly reason: "state_mismatch" | "too_many_secrets" };

/** 始める・再開するセッションに渡すシークレットの ID。asked が無ければ、非公開のリポジトリの「いつも渡す」だけ */
export async function chooseSecrets(db: Db, owner: SessionOwner, repository: RepositoryRow, asked: readonly string[] | undefined, isPrivate: PrivateRepositoryCheck | undefined): Promise<Chosen> {
  if (asked?.length === 0) return { ok: true, ids: [] };
  const winners = winningSecrets(await readSessionSecrets(db, owner)).filter(({ row }) => row.has_value);
  if (asked !== undefined) {
    const ids = [...new Set(asked)];
    // 画面が読んだ後に、消えたか、ほかの置き場が勝つようになった。読み直して選び直してもらう
    return ids.every((id) => winners.some(({ row }) => row.secret_id === id)) ? { ok: true, ids } : { ok: false, reason: "state_mismatch" };
  }
  const delivery = await deliveryOf(winners, async () => (await isPrivate?.(repository)) === true);
  const ids = winners.filter((secret) => delivery(secret) === "always").map(({ row }) => row.secret_id);
  return ids.length > SESSION_SECRETS_MAX ? { ok: false, reason: "too_many_secrets" } : { ok: true, ids };
}

// 渡すと、その設定を読む CLI が要るシークレットの名前
const CLI_OF: Readonly<Record<string, SessionCli>> = { AWS_CONFIG_FILE: "aws", GOOGLE_APPLICATION_CREDENTIALS: "gcloud" };

/** 渡すと決めたシークレットを使うのに要る、クラウドの CLI。要らなければ空 */
export async function clisFor(db: Db, owner: SessionOwner, ids: readonly string[]): Promise<SessionCli[]> {
  const needed = new Set((await readSessionSecrets(db, owner)).flatMap(({ row }) => (ids.includes(row.secret_id) ? [CLI_OF[row.name]] : [])));
  return sessionCli.options.filter((cli) => needed.has(cli));
}

type Request = z.infer<typeof sessionSecretsRequest>;
// secretIds と writes は、渡した記録（操作の記録の対象と、渡したことのあるシークレットの行）。refusal はログにだけ出す理由
export type DeliveredSecrets =
  | { readonly ok: true; readonly sealed: SealedSecrets; readonly secretIds: readonly string[]; readonly writes: readonly TransactItem[] }
  | { readonly ok: false; readonly refusal: string };

const refused = (refusal: string): DeliveredSecrets => ({ ok: false, refusal });
const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));

/** このマシンで始める途中のセッション 1 つに渡す値を復号し、要求の公開鍵で包む。1 つでも渡せなければ、どれも渡さない */
export async function deliverSecrets(db: Db, machine: MachineRow, request: Request, nowMs: number, decrypt: SecretDecryptor | undefined): Promise<DeliveredSecrets> {
  if (decrypt === undefined) return refused("not_configured");
  const session = (await load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machine.machine_id, session_id: request.session_id }), "local"))?.row ?? null;
  if (session === null || session.generation !== request.generation || session.instruction !== "start") return refused("not_starting");
  const ids = session.secret_ids ?? [];
  if (ids.length === 0) return refused("nothing_chosen");
  const project = await loadProject(db, session.project_id);
  const teamId = project?.row.current_team_id;
  if (teamId !== session.team_id || project?.row.transfer_in_progress !== undefined) return refused("assignment_changed");
  if (!teamEnabled(machine, teamId) || (await seatOf(db, teamId as Id<"team">, machine.user_id as Id<"usr">)) === null) return refused("no_seat");

  const candidates = await readSessionSecrets(db, { userId: machine.user_id, projectId: session.project_id, teamId });
  const chosen = ids.flatMap((id) => candidates.filter(({ row }) => row.secret_id === id));
  const values = await Promise.all(chosen.map(({ row }) => load(db, secretValueCodec, secretValueKey(row), "secrets")));
  if (chosen.length !== ids.length || values.includes(null)) return refused("secret_gone");

  const plain: SessionSecrets = await Promise.all(chosen.map(async ({ row }, k) => ({ name: row.name, kind: row.kind, value: await decrypt(values[k]!.row.ciphertext, row) })));
  return {
    ok: true,
    sealed: await sealCode(request.public_key, JSON.stringify(plain), "session-secrets"),
    secretIds: ids,
    writes: givenWrites(chosen, teamId, machine.user_id, nowMs),
  };
}

// 渡したことのあるシークレットの行。本人の置き場の値は、席を外しても本人のものなので残さない
const givenWrites = (chosen: readonly SessionSecret[], teamId: string, userId: string, nowMs: number): TransactItem[] =>
  chosen
    .filter(({ holder }) => holder !== "user")
    .map(({ row }) => {
      const given = { version: 1, team_id: teamId, user_id: userId, secret_id: row.secret_id, name: row.name, given_at: new Date(nowMs).toISOString(), expire_at: expireAtSeconds(nowMs + AUDIT_RETENTION_DAYS * 86_400_000) };
      return { ...putIfAbsent({ table: "local", item: rowToCreate(givenSecretCodec, given), onConflict: "fail" }), condition: ANY };
    });
