import { createHash } from "node:crypto";
import { awsSsoConfig } from "@nd-factory/contracts/aws-sso";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { type CliFailure, clisOfSecretNames, sessionCli, type SessionCli, type SessionSecrets, type sessionSecretsRequest } from "@nd-factory/contracts/machine-endpoint";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { givenSecretCodec, type MachineRow, type SealedSecrets, type SessionContainerRow, SESSION_SECRETS_MAX } from "@nd-factory/contracts/rows/local";
import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { type SecretRow, SESSION_SECRET_VALUES_MAX_BYTES, secretValueCodec, secretValueKey } from "@nd-factory/contracts/rows/secrets";
import { toolLabelOf } from "@nd-factory/contracts/secret-tools";
import { secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { sealCode } from "@nd-factory/core/sealed-code";
import type { Id } from "@nd-factory/core/ids";
import type { z } from "zod";
import { supportsFeature } from "../machines/features.ts";
import { load } from "../projects/rows.ts";
import { accountSecretRows, deliveryOf, ownSecretRows, type PrivateRepositoryCheck, readSessionSecrets, receivedSecretRows, secretRowsOf, type SessionOwner, type SessionSecret, winningSecrets } from "../secrets/delivery.ts";
import type { SecretDecryptor } from "../secrets/encrypt.ts";
import { type Failed, failed, failedAtLimit } from "../teams/rules.ts";
import { seatOf } from "../teams/seats-of.ts";
import { readContainers } from "./consultations.ts";
import { clisForClouds } from "./session-clouds.ts";
import { sessionOfRequest, stillSeated } from "./session-givable.ts";
import { ANY } from "./rows.ts";

// セッションに渡すシークレット（docs/nd-factory/detail/secrets.md の「渡し方の決まり」「コンテナへの展開」）。
// 始めるときに渡す ID を決めて行に残し、nd ランタイムが受け取るときに、今の席と割り当てでもう一度照らす

type Chosen = { readonly ok: true; readonly ids: string[] } | Failed;

/** 始める・再開するセッションに渡すシークレットの ID。asked が無ければ、非公開のリポジトリの「いつも渡す」だけ */
export async function chooseSecrets(db: Db, owner: SessionOwner, repository: RepositoryRow, asked: readonly string[] | undefined, isPrivate: PrivateRepositoryCheck | undefined): Promise<Chosen> {
  if (asked?.length === 0) return { ok: true, ids: [] };
  const winners = winningSecrets(await readSessionSecrets(db, owner)).filter(({ row }) => row.has_value);
  if (asked !== undefined) {
    const ids = [...new Set(asked)];
    // フロントが読んだ後に、消えたか、ほかの置き場が勝つようになった。読み直して選び直してもらう
    return ids.every((id) => winners.some(({ row }) => row.secret_id === id)) ? { ok: true, ids } : failed(409, "state_mismatch");
  }
  const delivery = await deliveryOf(winners, async () => (await isPrivate?.(repository)) === true);
  const ids = winners.filter((secret) => delivery(secret) === "always").map(({ row }) => row.secret_id);
  return ids.length > SESSION_SECRETS_MAX ? failedAtLimit(409, "too_many_secrets", ids.length, SESSION_SECRETS_MAX) : { ok: true, ids };
}

type Runtime = Pick<MachineRow, "runtime_version" | "runtime_features">;
const isMission = (row: Pick<SessionContainerRow, "consultation">): boolean => row.consultation?.mission === true;

/**
 * 本人のアカウントのシークレットをすべて渡すセッションか（ミッションのセッション。docs/nd-factory/detail/secrets.md の「ミッションのセッションへ渡す」）。
 * 受け取れない版の nd ランタイムと、その版で始めて動いているセッションには渡さない。次の再開で渡る
 */
export const takesAccountSecrets = (row: SessionContainerRow, machine: Runtime): boolean => isMission(row) && supportsFeature(machine, "account_secrets") && (row.instruction === "start" || row.live_secrets === true);

/** このセッションに渡すシークレット。ミッションのセッションには、そのアカウントグループで使える本人のアカウントの全部、ほかは行に残した ID のうち今も渡せるものを、ID の並びのまま返す */
export async function givenSecrets(db: Db, machine: Runtime & Pick<MachineRow, "user_id">, session: SessionContainerRow): Promise<SessionSecret[]> {
  if (isMission(session)) return takesAccountSecrets(session, machine) ? (await accountSecretRows(db, machine.user_id, session.account_group)).map((row) => ({ holder: "user", row })) : [];
  const ids = session.secret_ids ?? [];
  if (ids.length === 0) return [];
  const candidates = await readSessionSecrets(db, { userId: machine.user_id, projectId: session.project_id, teamId: session.team_id, accountGroup: session.account_group });
  return ids.flatMap((id) => candidates.filter(({ row }) => row.secret_id === id));
}

/**
 * このマシンのセッションに渡したシークレットの名前（重ねず、名前の順）。無くした PC の値を替えるために出す（docs/nd-factory/pc-stop.md の「無くした・壊れた PC」）。
 * 渡した後に組やプロジェクトから外した値も PC に残っているので含める。席を外れたチームの分は、名前も見せない。消したシークレットと取りやめた渡しは、行が無いので出ない
 */
export async function machineSecretNames(db: Db, machine: MachineRow): Promise<string[]> {
  const sessions = await readContainers(db, machine.machine_id);
  const teamIds = [...new Set(sessions.map((row) => row.team_id))];
  const seated = new Set((await Promise.all(teamIds.map(async (id) => ((await seatOf(db, id as Id<"team">, machine.user_id as Id<"usr">)) === null ? [] : [id])))).flat());
  const shared = sessions.filter((row) => seated.has(row.team_id));
  const holders = [...new Set([machine.user_id, ...shared.flatMap((row) => [row.project_id, row.team_id])])];
  const rows = (await Promise.all(holders.map((id) => secretRowsOf(db, id)))).flat();
  // プロジェクトの置き場には、前のチームが登録した行が残りうる
  const visible = rows.filter((row) => row.team_id === undefined || seated.has(row.team_id));
  // ほかのプロジェクトから渡されたもの。元のチームに席が無くても、席のあるプロジェクトへ渡ったものなので出す
  const places = new Map(shared.map((row) => [`${row.project_id}#${row.team_id}`, row]));
  const received = (await Promise.all([...places.values()].map((row) => receivedSecretRows(db, row.project_id, row.team_id)))).flat();
  const given = new Set(sessions.flatMap((row) => [...(row.secret_ids ?? []), ...(row.secrets_placed?.secret_ids ?? []), ...(row.secrets_noticed ?? [])]));
  // ミッションのセッションは渡した ID を持たない。渡した後に別のアカウントグループへ移した値も PC に残っているので、グループで絞らない
  const account = sessions.some((row) => takesAccountSecrets(row, machine)) ? rows.filter((row) => row.holder_id === machine.user_id && row.has_value) : [];
  return [...new Set([...[...visible, ...received].filter((row) => given.has(row.secret_id)), ...account].map((row) => row.name))].sort();
}

/** アカウントのシークレットの一覧の要約値。登録・値の変更・削除のどれでも変わる。時刻の前後で比べないので、並んだ書き込みを見落とさない */
export const accountDigest = (rows: readonly SecretRow[]): string => createHash("sha256").update(JSON.stringify(rows.map((row) => [row.secret_id, row.value_updated_at ?? row.updated_at]))).digest("hex");

/** 渡すシークレットと、証明を渡すクラウドを使うのに要る、クラウドの CLI。要らなければ空 */
export function clisFor(given: readonly SessionSecret[], clouds: readonly CloudName[] = []): SessionCli[] {
  const ofSecrets = clisOfSecretNames(given.map(({ row }) => row.name));
  const needed = new Set([...ofSecrets, ...clisForClouds(clouds)]);
  return sessionCli.options.filter((cli) => needed.has(cli));
}

type Request = z.infer<typeof sessionSecretsRequest>;
// secretIds と writes は、渡した記録（操作の記録の対象と、渡したことのあるシークレットの行）。revision は包んだ組の版。nextAfter は、続きがあるときの次の要求の after。refusal はログにだけ出す理由
export type DeliveredSecrets =
  | { readonly ok: true; readonly sealed: SealedSecrets; readonly revision: number; readonly nextAfter?: string | undefined; readonly secretIds: readonly string[]; readonly writes: readonly TransactItem[] }
  | { readonly ok: false; readonly refusal: string };

const refused = (refusal: string): DeliveredSecrets => ({ ok: false, refusal });

/** 動いている間にシークレットを届けられるセッションか。読み込みの仕組みの無いセッションには届けない（次の再開で渡る） */
export const takesLiveSecrets = (row: SessionContainerRow): boolean => row.state === "running" && row.instruction !== "start" && row.live_secrets === true;

/** 動いているセッションのうち、今の組をまだ置いていないもの（secrets.md の「届ける道」） */
export const wantsSecrets = (row: SessionContainerRow): boolean => takesLiveSecrets(row) && (row.secrets_revision ?? 0) > (row.secrets_placed?.revision ?? 0);

/**
 * 渡した値が変わったか消えていて届け直すなら、今も渡せる ID。届け直さないなら null（secrets.md の「値の変更と削除」）。
 * 渡すプロジェクトから外しただけでは届け直さない（元に戻せる）。別のアカウントグループへ移したものは、消したものと同じに外して届け直す。ほかの理由で届けるときは、残すと受け渡しの全部が断られるので外す。
 * 比べる元は、置けた時刻でなく、始めたか版を上げた時刻にする。値を読むのはその後なので、読んでから置くまでの変更も見落とさない
 */
export async function secretsAfterChange(db: Db, userId: string, session: SessionContainerRow): Promise<string[] | null> {
  const given = session.secret_ids ?? [];
  if (given.length === 0) return null;
  const rows = (await readSessionSecrets(db, { userId, projectId: session.project_id, teamId: session.team_id, accountGroup: session.account_group })).flatMap(({ row }) => (given.includes(row.secret_id) ? [row] : []));
  const left = given.filter((id) => rows.some((row) => row.secret_id === id));
  const since = Math.max(...[session.created_at, session.resumed_at, session.secrets_revised_at].flatMap((at) => (at === undefined ? [] : [Date.parse(at)])));
  // 値を入れ替えた日時の無い行は、最後の変更の日時で見る。値のほかの変更でも届け直すが、同じ値を置くだけである
  const changed = rows.some((row) => Date.parse(row.value_updated_at ?? row.updated_at) > since);
  if (changed) return left;
  if (left.length === given.length) return null;
  if (wantsSecrets(session)) return left;
  const held = (await Promise.all([ownSecretRows(db, userId, session.account_group), secretRowsOf(db, session.project_id), receivedSecretRows(db, session.project_id, session.team_id), secretRowsOf(db, session.team_id)])).flat();
  return given.every((id) => held.some((row) => row.secret_id === id)) ? null : left;
}

/** 続きから順に、1 回に届ける量に収まる件数。1 つの値は量の上限より小さいので、必ず 1 件は進む */
function fitting(values: readonly { readonly value: string }[]): number {
  let bytes = 0;
  const over = values.findIndex(({ value }) => (bytes += Buffer.byteLength(value)) > SESSION_SECRET_VALUES_MAX_BYTES);
  return over === -1 ? values.length : over;
}

/**
 * このマシンで始める途中のセッションか、今の組を待つ動いているセッション 1 つに渡す値を復号し、要求の公開鍵で包む。選んで渡すものは、1 つでも渡せなければ、どれも渡さない。
 * アカウントの全部を渡すミッションのセッションには、量と件数の上限で分けて ID の順に渡す。読む間に消えたものは飛ばす（次のハートビートで組が変わったと分かり、届け直す）
 */
export async function deliverSecrets(db: Db, machine: MachineRow, request: Request, nowMs: number, decrypt: SecretDecryptor | undefined): Promise<DeliveredSecrets> {
  if (decrypt === undefined) return refused("not_configured");
  const session = await sessionOfRequest(db, machine, request);
  if (session === null || (session.instruction !== "start" && !wantsSecrets(session))) return refused("not_starting");
  const account = takesAccountSecrets(session, machine);
  const ids = session.secret_ids ?? [];
  // 動いているセッションの組がすべて消えたら、空の組を届けて、置き場の前の値を消す。アカウントに 1 件も無いミッションのセッションも、空の組で始める
  if (!account && ids.length === 0 && !wantsSecrets(session)) return refused("nothing_chosen");
  const seated = await stillSeated(db, machine, session);
  if (!seated.ok) return refused(seated.refusal);
  const { teamId } = seated;

  const left = (await givenSecrets(db, machine, session)).filter(({ row }) => request.after === undefined || row.secret_id > request.after);
  const loaded = await Promise.all((account ? left.slice(0, SESSION_SECRETS_MAX) : left).map(async (secret) => ({ secret, value: await load(db, secretValueCodec, secretValueKey(secret.row), "secrets") })));
  const found = loaded.flatMap(({ secret, value }) => (value === null ? [] : [{ secret, stored: value.row }]));
  if (!account && found.length !== ids.length) return refused("secret_gone");

  const opened: SessionSecrets = await Promise.all(
    found.map(async ({ secret: { row }, stored }) => {
      const value = await decrypt(stored, row);
      // リージョンのある行の暗号文は開始 URL なので、ここで設定ファイルにする。登録を受ける関数は復号できず、1 つを変えたときに組み立て直せない
      return { name: row.name, kind: row.kind, value: row.sso_region === undefined ? value : awsSsoConfig({ start_url: value, region: row.sso_region }) };
    }),
  );
  // 合計の上限は、値を読んで初めて分かる。選んで渡すものは、超えたら、どれも渡さない（docs/nd-factory/secret-transfer.md の「上限」）
  const count = fitting(opened);
  if (!account && count < opened.length) return refused("secrets_too_large");
  const chosen = found.slice(0, count).map(({ secret }) => secret);
  // 収まらなかったものがあれば渡した最後から、無ければ読んだ最後から続ける
  const last = count < opened.length ? chosen.at(-1) : loaded.at(-1)?.secret;
  const nextAfter = last !== undefined && last !== left.at(-1) ? last.row.secret_id : undefined;
  return {
    ok: true,
    sealed: await sealCode(request.public_key, JSON.stringify(opened.slice(0, count)), "session-secrets"),
    revision: session.secrets_revision ?? 0,
    nextAfter,
    secretIds: chosen.map(({ row }) => row.secret_id),
    writes: givenWrites(chosen, teamId, machine.user_id, nowMs),
  };
}

// 渡したことのあるシークレットの名前を残す日数。渡した値は操作の記録の期限の後も使え、席を外した人の分を作り直すのに名前が要るので、記録の期間と分ける
const GIVEN_SECRET_RETENTION_DAYS = 365;

// 渡したことのあるシークレットの行。本人の置き場の値は、席を外しても本人のものなので残さない
const givenWrites = (chosen: readonly SessionSecret[], teamId: string, userId: string, nowMs: number): TransactItem[] =>
  chosen
    .filter(({ holder }) => holder !== "user")
    .map(({ row }) => {
      const given = { version: 1, team_id: teamId, user_id: userId, secret_id: row.secret_id, name: row.name, given_at: new Date(nowMs).toISOString(), expire_at: expireAtSeconds(nowMs + GIVEN_SECRET_RETENTION_DAYS * 86_400_000) };
      return { ...putIfAbsent({ table: "local", item: rowToCreate(givenSecretCodec, given), onConflict: "fail" }), condition: ANY };
    });

/** 知らせに載せるシークレットの行と、上限で切って載せない残りの数 */
type AddedSecrets = { readonly rows: readonly SecretRow[]; readonly remaining: number };

/**
 * 今の版で足したシークレットの行。選んで渡すものは、前に置いた組に無かった ID で見る。アカウントの全部を渡すミッションのセッションは ID を持たないので、
 * 前に置けた版（無ければ、始めたか再開した時刻）の後、今の版に上げた時刻までに登録したもので見る。値の変更は、どちらでも足したことにしない。
 * ミッションのセッションで上限を超えた分は切り、切った数を remaining で返す
 */
export async function addedSecrets(db: Db, userId: string, row: SessionContainerRow): Promise<AddedSecrets> {
  if (isMission(row)) {
    const since = Math.max(...[row.created_at, row.resumed_at, row.secrets_placed?.at].flatMap((at) => (at === undefined ? [] : [Date.parse(at)])));
    const until = Date.parse(row.secrets_revised_at ?? row.created_at);
    const isAdded = ({ created_at: at }: SecretRow): boolean => at !== undefined && Date.parse(at) > since && Date.parse(at) <= until;
    const all = (await accountSecretRows(db, userId, row.account_group)).filter(isAdded);
    const rows = all.slice(-SESSION_SECRETS_MAX);
    return { rows, remaining: all.length - rows.length };
  }
  const before = row.secrets_placed?.secret_ids ?? [];
  const added = (row.secret_ids ?? []).filter((id) => !before.includes(id));
  if (added.length === 0) return { rows: [], remaining: 0 };
  const candidates = await readSessionSecrets(db, { userId, projectId: row.project_id, teamId: row.team_id, accountGroup: row.account_group });
  return { rows: candidates.flatMap(({ row: secret }) => (added.includes(secret.secret_id) ? [secret] : [])), remaining: 0 };
}

/**
 * 動いているセッションへ後から渡したシークレットを、オーガナイザーとバトラーの会話へ知らせる文（secrets.md の「会話への知らせ」）。
 * 名前・ツールと何の値か・種類・用途の説明と使い方だけを書き、値は書かない。足したものが今の行に無ければ（置いた後に消した）書かない。
 * noticed は前に知らせた ID、missing は要るのに入れられなかったクラウドの CLI、failures はその失敗した段（secrets.md の「クラウドの CLI」）
 */
export const secretsGivenText = ({ rows, remaining }: AddedSecrets, noticed: readonly string[], missing: readonly SessionCli[] = [], failures: readonly CliFailure[] = []): string | null =>
  rows.length === 0 ? null : secretsNoticeText(rows.map((row) => ({ name: row.name, kind: row.kind, label: toolLabelOf(row) ?? undefined, description: row.description, again: noticed.includes(row.secret_id) })), missing, failures, remaining);
