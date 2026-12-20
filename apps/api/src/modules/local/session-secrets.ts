import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { clisOfSecretNames, sessionCli, type SessionCli, type SessionSecrets, type sessionSecretsRequest } from "@nd-factory/contracts/machine-endpoint";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { givenSecretCodec, type MachineRow, type SealedSecrets, type SessionContainerRow, SESSION_SECRETS_MAX } from "@nd-factory/contracts/rows/local";
import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { SESSION_SECRET_VALUES_MAX_BYTES, secretValueCodec, secretValueKey } from "@nd-factory/contracts/rows/secrets";
import { AUDIT_RETENTION_DAYS } from "@nd-factory/core/audit";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { sealCode } from "@nd-factory/core/sealed-code";
import type { z } from "zod";
import { load } from "../projects/rows.ts";
import { deliveryOf, type PrivateRepositoryCheck, readSessionSecrets, type SessionOwner, type SessionSecret, winningSecrets } from "../secrets/delivery.ts";
import type { SecretDecryptor } from "../secrets/encrypt.ts";
import { clisForClouds } from "./session-clouds.ts";
import { sessionOfRequest, stillSeated } from "./session-givable.ts";
import { ANY } from "./rows.ts";

// セッションに渡すシークレット（docs/nd-factory/detail/secrets.md の「渡し方の決まり」「コンテナへの展開」）。
// 始めるときに渡す ID を決めて行に残し、nd ランタイムが受け取るときに、今の席と割り当てでもう一度照らす

type Chosen = { readonly ok: true; readonly ids: string[] } | { readonly ok: false; readonly reason: "state_mismatch" | "too_many_secrets" };

/** 始める・再開するセッションに渡すシークレットの ID。asked が無ければ、非公開のリポジトリの「いつも渡す」だけ */
export async function chooseSecrets(db: Db, owner: SessionOwner, repository: RepositoryRow, asked: readonly string[] | undefined, isPrivate: PrivateRepositoryCheck | undefined): Promise<Chosen> {
  if (asked?.length === 0) return { ok: true, ids: [] };
  const winners = winningSecrets(await readSessionSecrets(db, owner)).filter(({ row }) => row.has_value);
  if (asked !== undefined) {
    const ids = [...new Set(asked)];
    // フロントが読んだ後に、消えたか、ほかの置き場が勝つようになった。読み直して選び直してもらう
    return ids.every((id) => winners.some(({ row }) => row.secret_id === id)) ? { ok: true, ids } : { ok: false, reason: "state_mismatch" };
  }
  const delivery = await deliveryOf(winners, async () => (await isPrivate?.(repository)) === true);
  const ids = winners.filter((secret) => delivery(secret) === "always").map(({ row }) => row.secret_id);
  return ids.length > SESSION_SECRETS_MAX ? { ok: false, reason: "too_many_secrets" } : { ok: true, ids };
}

/** 渡すと決めたシークレットと、証明を渡すクラウドを使うのに要る、クラウドの CLI。要らなければ空 */
export async function clisFor(db: Db, owner: SessionOwner, ids: readonly string[], clouds: readonly CloudName[] = []): Promise<SessionCli[]> {
  const ofSecrets = ids.length === 0 ? [] : clisOfSecretNames((await readSessionSecrets(db, owner)).flatMap(({ row }) => (ids.includes(row.secret_id) ? [row.name] : [])));
  const needed = new Set([...ofSecrets, ...clisForClouds(clouds)]);
  return sessionCli.options.filter((cli) => needed.has(cli));
}

type Request = z.infer<typeof sessionSecretsRequest>;
// secretIds と writes は、渡した記録（操作の記録の対象と、渡したことのあるシークレットの行）。revision は包んだ組の版。refusal はログにだけ出す理由
export type DeliveredSecrets =
  | { readonly ok: true; readonly sealed: SealedSecrets; readonly revision: number; readonly secretIds: readonly string[]; readonly writes: readonly TransactItem[] }
  | { readonly ok: false; readonly refusal: string };

const refused = (refusal: string): DeliveredSecrets => ({ ok: false, refusal });

/** 動いているセッションのうち、後から足した組をまだ置いていないもの（secrets.md の「届ける道」）。読み込みの仕組みの無いセッションには届けない（次の再開で渡る） */
export const wantsSecrets = (row: SessionContainerRow): boolean =>
  row.state === "running" && row.instruction !== "start" && row.consultation === undefined && row.live_secrets === true && (row.secrets_revision ?? 0) > (row.secrets_placed?.revision ?? 0);

/** このマシンで始める途中のセッションか、後から足した組を待つ動いているセッション 1 つに渡す値を復号し、要求の公開鍵で包む。1 つでも渡せなければ、どれも渡さない */
export async function deliverSecrets(db: Db, machine: MachineRow, request: Request, nowMs: number, decrypt: SecretDecryptor | undefined): Promise<DeliveredSecrets> {
  if (decrypt === undefined) return refused("not_configured");
  const session = await sessionOfRequest(db, machine, request);
  if (session === null || (session.instruction !== "start" && !wantsSecrets(session))) return refused("not_starting");
  const ids = session.secret_ids ?? [];
  if (ids.length === 0) return refused("nothing_chosen");
  const seated = await stillSeated(db, machine, session);
  if (!seated.ok) return refused(seated.refusal);
  const { teamId } = seated;

  const candidates = await readSessionSecrets(db, { userId: machine.user_id, projectId: session.project_id, teamId });
  const chosen = ids.flatMap((id) => candidates.filter(({ row }) => row.secret_id === id));
  const values = await Promise.all(chosen.map(({ row }) => load(db, secretValueCodec, secretValueKey(row), "secrets")));
  if (chosen.length !== ids.length || values.includes(null)) return refused("secret_gone");

  const plain: SessionSecrets = await Promise.all(chosen.map(async ({ row }, k) => ({ name: row.name, kind: row.kind, value: await decrypt(values[k]!.row, row) })));
  // 合計の上限は、値を読んで初めて分かる。超えたら、どれも渡さない（docs/nd-factory/secret-transfer.md の「上限」）
  if (plain.reduce((sum, { value }) => sum + Buffer.byteLength(value), 0) > SESSION_SECRET_VALUES_MAX_BYTES) return refused("secrets_too_large");
  return {
    ok: true,
    sealed: await sealCode(request.public_key, JSON.stringify(plain), "session-secrets"),
    revision: session.secrets_revision ?? 0,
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

const KIND_WORDS: Readonly<Record<SessionSecret["row"]["kind"], string>> = { env: "環境変数", file: "ファイル（環境変数がパスを持つ）" };

/**
 * 動いているセッションへ後から渡したシークレットを、オーガナイザーとバトラーの会話へ知らせる文（secrets.md の「会話への知らせ」）。
 * 名前・種類・用途の説明と使い方だけを書き、値は書かない。足したものが今の行に無ければ（置いた後に消した）書かない。
 * missing は、要るのに入れられなかったクラウドの CLI で、次の再開で入れ直すことを添える（secrets.md の「クラウドの CLI」）
 */
export async function secretsGivenText(db: Db, owner: SessionOwner, added: readonly string[], missing: readonly SessionCli[] = []): Promise<string | null> {
  if (added.length === 0) return null;
  const rows = (await readSessionSecrets(db, owner)).filter(({ row }) => added.includes(row.secret_id));
  if (rows.length === 0) return null;
  const lines = rows.map(({ row }) => `- ${row.name}（${KIND_WORDS[row.kind]}）${row.description === undefined ? "" : `: ${row.description}`}`);
  return [
    "このセッションにシークレットが追加されました。値はここに書きません。",
    ...lines,
    "次の Bash の呼び出しと、新しいシェル・ターミナルから環境変数として使えます。動いているサーバーとスーパーバイザーは、起動し直すと読みます。",
    ...(missing.length === 0 ? [] : [`${missing.map((cli) => `\`${cli}\``).join("・")} を入れられませんでした。値は SDK とほかの道具から使えます。CLI は次の再開で入れ直します。`]),
  ].join("\n");
}
