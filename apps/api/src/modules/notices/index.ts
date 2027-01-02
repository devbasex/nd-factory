import { createHash } from "node:crypto";
import { FEATURE_DISABLED, NOTICE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { digestHoursOf, destinationCodec, type DestinationRow, isOwnNotice, type OwnNoticeKind, noticeCodec, type NoticeRow } from "@nd-factory/contracts/rows/notices";
import type { Principal } from "@nd-factory/core/auth";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, idEpochMs, newId } from "@nd-factory/core/ids";
import type { ProjectModuleDeps } from "../projects/index.ts";
import { load, type Loaded, parsed, personOf, sharedVisibleProjects } from "../projects/rows.ts";
import { DEFAULT_PAGE_LIMIT, failed, pageOf } from "../teams/rules.ts";
import { destinationsOf, languageOf, type NoticeFlags, noticeOn, receivingOf, stateAfter, userPk } from "./deliver.ts";
import type { SecretStore } from "./secrets.ts";
import type { Sender } from "./send.ts";

// 通知と通知先の操作（F14・F15）のハンドラー。どれも自分の行だけを読み書きする

export type NoticeModuleDeps = Pick<ProjectModuleDeps, "visibleProjects"> & {
  readonly webOrigin: string;
  readonly send: Sender;
  readonly flags: NoticeFlags;
  readonly secrets: SecretStore;
  // 通知先の秘密の名前の頭
  readonly secretPrefix: string;
};

type Page = { readonly limit?: number; readonly cursor?: string };

const NOT_FOUND: HandlerOutput = { result: failed(404, "not_found"), writes: [] };
const done = (item: object, writes: HandlerOutput["writes"] = []): HandlerOutput => ({ result: { ok: true, item } as HandlerOutput["result"], writes });

type NoticeRange = { readonly op: "begins_with"; readonly value: string } | { readonly op: "between"; readonly low: string; readonly high: string };

// 通知の ID の時刻が、行の発生の時刻より後へずれ得る長さ。newId は同じ実行環境で前に作った ID の時刻より戻らないので、ずれは
// 「発生の時刻を取ってから行を作るまで」（長くても Lambda の 1 回の上限の 15 分）と「OS の時計が戻った分」の和になる。後者にも 15 分を見る
const ID_AHEAD_MAX_MS = 30 * 60_000;

// その ID の通知があり得る鍵の範囲。ID の時刻は発生の時刻より前にならないので、上の端は ID の時刻でよい
function rangeOf(noticeId: Id<"ntc">): NoticeRange {
  const at = idEpochMs(noticeId);
  return { op: "between", low: `NOTICE#${new Date(at - ID_AHEAD_MAX_MS).toISOString()}`, high: `NOTICE#${new Date(at).toISOString()}#${noticeId}` };
}

// 自分の通知を range の中で新しい順に、accept を通る行が limit 件になるまで読む
async function newestNotices(db: Db, userId: string, range: NoticeRange, accept: (row: NoticeRow) => boolean, limit: number): Promise<Loaded<NoticeRow>[]> {
  const out: Loaded<NoticeRow>[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page = await db.query("notices", { partition: { column: "pk", value: userPk(userId) }, sort: { column: "sk", ...range } }, { consistent: true, descending: true, startKey });
    out.push(...page.items.map((raw) => parsed(noticeCodec, raw)).filter((n) => accept(n.row)));
    startKey = page.lastKey;
  } while (startKey !== null && out.length < limit);
  return out.slice(0, limit);
}

// 一覧に並べる通知。本人だけに作る知らせ（所有PC の知らせ・多要素認証の変更と確かめの依頼・コネクタの認証の依頼）はプロジェクトを持たず、フロントの帯・所有PC・セッションの欄・設定に出す
type ListedNotice = NoticeRow & { readonly project_id: string; readonly kind: Exclude<NoticeRow["kind"], OwnNoticeKind> };
const listed = (row: NoticeRow): row is ListedNotice => row.project_id !== undefined && !isOwnNotice(row.kind);

// 持ち主だけが読める依頼の通知は、依頼と同じく、本人のログインにだけ見せる（委任には無いものと同じ）
const readable = (principal: Principal, row: NoticeRow): boolean => row.owner_only !== true || principal.kind === "human";

const cursorOf = (row: NoticeRow): string => `${row.occurred_at}#${row.notice_id}`;

const listHandler =
  (deps: NoticeModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Page;
    const visible = new Set<string>(await deps.visibleProjects(ctx.principal));
    const limit = item.limit ?? DEFAULT_PAGE_LIMIT;
    const range: NoticeRange = item.cursor === undefined ? { op: "begins_with", value: "NOTICE#" } : { op: "between", low: "NOTICE#", high: `NOTICE#${item.cursor}` };
    const accept = (row: NoticeRow) => cursorOf(row) !== item.cursor && listed(row) && visible.has(row.project_id) && readable(ctx.principal, row);
    const rows = (await newestNotices(ctx.db, personOf(ctx), range, accept, limit + 1)).map((n) => n.row).filter(listed);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      result: {
        ok: true,
        items: items.map(({ notice_id, project_id, kind, target_id, occurred_at, read_at }) => ({ notice_id, project_id, kind, target_id, occurred_at, read_at: read_at ?? null })),
        next_cursor: rows.length > limit && last !== undefined ? cursorOf(last) : null,
      },
      writes: [],
    };
  };

const markReadHandler =
  (deps: NoticeModuleDeps): Handler =>
  async (raw, ctx) => {
    const { notice_id, via } = raw as { readonly notice_id: Id<"ntc">; readonly via?: DestinationRow["kind"] };
    const [read] = await newestNotices(ctx.db, personOf(ctx), rangeOf(notice_id), (row) => row.notice_id === notice_id && readable(ctx.principal, row), 1);
    if (read === undefined || !(await sharedVisibleProjects(deps.visibleProjects, ctx)).some((id) => id === read.row.project_id)) return NOT_FOUND;
    if (read.row.read_at !== undefined) return done({ notice_id, read_at: read.row.read_at });
    const read_at = ctx.clock.iso();
    const marked = done({ notice_id, read_at }, [replaceRead({ table: "notices", codec: noticeCodec, read, next: { ...read.row, read_at }, onConflict: "rebuild" })]);
    // 通知から開いて初めて読んだときだけ、その通知を使ったと残す。読み直しでは残さない
    return via === undefined ? marked : { ...marked, auditFeature: NOTICE_FLAGS[via] };
  };

const targetView = ({ destination_id, kind, last4, fingerprint, device, environment, name, state, created_at, ...row }: DestinationRow) => ({
  destination_id,
  kind,
  last4,
  fingerprint,
  device: device ?? null,
  environment: environment ?? null,
  name: name ?? null,
  state,
  ...receivingOf(row),
  created_at,
});

const targetsListHandler: Handler = async (raw, ctx) => {
  const page = pageOf((await destinationsOf(ctx.db, personOf(ctx))).map((d) => d.row), (r) => r.destination_id, raw as Page);
  return { result: { ok: true, items: page.items.map(targetView), next_cursor: page.next_cursor }, writes: [] };
};

type CreateItem = { readonly idempotency_key: string; readonly show_details?: boolean } & (
  | { readonly kind: "web_push"; readonly endpoint: string; readonly p256dh: string; readonly auth: string }
  | { readonly kind: "slack"; readonly webhook_url: string }
);

type Settings = Partial<Pick<DestinationRow, "show_details" | "digest" | "digest_hours" | "device" | "environment">> & { readonly name?: string | null };

// 渡した設定だけを書き換える。省いた設定は今のままで、null を渡した設定（名前）は列を消す。行の列は null を持たない
const withSettings = (read: Loaded<DestinationRow>, settings: Settings): HandlerOutput => {
  const given = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
  const next = Object.fromEntries(Object.entries({ ...read.row, ...given }).filter(([, value]) => value !== null)) as DestinationRow;
  return done(targetView(next), [replaceRead({ table: "notices", codec: destinationCodec, read, next, onConflict: "rebuild" })]);
};

// 値を秘密の器に置いてから行を書く。器の名前は冪等キーから決まるので、行を書けずに送り直しても器は増えない
const createHandler =
  (deps: NoticeModuleDeps): Handler =>
  async (raw, ctx) => {
    const { idempotency_key, kind, show_details, device, environment, ...value } = raw as CreateItem & Pick<DestinationRow, "device" | "environment">;
    const user_id = personOf(ctx);
    const address = "endpoint" in value ? value.endpoint : value.webhook_url;
    const fingerprint = createHash("sha256").update(address).digest("hex");
    const destination_id = newId("dst", ctx.clock);
    // 同じ宛先を 2 度足しても 1 つにする。詳しい内容を出すかと、端末の種類と環境は、後から渡した方に従う
    const known = (await destinationsOf(ctx.db, user_id)).find((d) => d.row.fingerprint === fingerprint);
    if (known !== undefined) return [show_details, device, environment].every((value) => value === undefined) ? done(targetView(known.row)) : withSettings(known, { show_details, device, environment });
    const secret_name = `${deps.secretPrefix}/${user_id}/${idempotency_key}`;
    await deps.secrets.put(secret_name, JSON.stringify(value));
    const row = { version: 1, destination_id, user_id, kind, secret_name, fingerprint, last4: address.slice(-4), ...(device === undefined ? {} : { device }), ...(environment === undefined ? {} : { environment }), state: "active", show_details: show_details ?? false, created_at: ctx.clock.iso() } as const;
    return done(targetView(row as unknown as DestinationRow), [putIfAbsent({ table: "notices", item: rowToCreate(destinationCodec, row), onConflict: "rebuild" })]);
  };

const loadDestination = (db: Db, userId: string, destinationId: string): Promise<Loaded<DestinationRow> | null> =>
  load(db, destinationCodec, { pk: userPk(userId), sk: `DEST#${destinationId}` }, "notices");

const updateHandler: Handler = async (raw, ctx) => {
  const { destination_id, digest_hours, ...settings } = raw as Settings & { readonly destination_id: string };
  const read = await loadDestination(ctx.db, personOf(ctx), destination_id);
  return read === null ? NOT_FOUND : withSettings(read, { ...settings, ...(digest_hours === undefined ? {} : { digest_hours: digestHoursOf(digest_hours) }) });
};

// 止まった通知先にも送る。届けば送れる状態へ戻す。本人にトグルが Off なら、送らずに 404 feature_disabled で断る
const testHandler =
  (deps: NoticeModuleDeps): Handler =>
  async (raw, ctx) => {
    const { destination_id } = raw as { readonly destination_id: string };
    const user = personOf(ctx);
    const read = await loadDestination(ctx.db, user, destination_id);
    if (read === null) return NOT_FOUND;
    if (!(await noticeOn(deps.flags, read.row))) return { result: failed(FEATURE_DISABLED.status, FEATURE_DISABLED.code), writes: [] };
    const language = await languageOf(ctx.db, user);
    if (!(await ctx.checkRequester())) return { result: failed(409, "state_mismatch"), writes: [] };
    const result = await deps.send(read.row, { kind: "test", url: `${deps.webOrigin}/me`, tag: destination_id }, language);
    const state = stateAfter(read.row.state, result);
    return done(
      { destination_id, sent: result === "unknown" ? null : result === "sent", state },
      state === read.row.state ? [] : [replaceRead({ table: "notices", codec: destinationCodec, read, next: { ...read.row, state }, onConflict: "state_mismatch" })],
    );
  };

// 値を先に消す。行を消せずに終わっても、外すをもう一度打てば続きから済む
const deleteHandler =
  (deps: NoticeModuleDeps): Handler =>
  async (raw, ctx) => {
    const { destination_id } = raw as { readonly destination_id: string };
    const read = await loadDestination(ctx.db, personOf(ctx), destination_id);
    if (read === null) return NOT_FOUND;
    await deps.secrets.remove(read.row.secret_name);
    return done({ destination_id }, [deleteIfVersion({ table: "notices", key: { pk: String(read.raw["pk"]), sk: String(read.raw["sk"]) }, expect: read.stored, onConflict: "rebuild" })]);
  };

export function createNoticeHandlers(deps: NoticeModuleDeps): Readonly<Record<string, Handler>> {
  return {
    "notices.list": listHandler(deps),
    "notices.mark_read": markReadHandler(deps),
    "notification_targets.list": targetsListHandler,
    "notification_targets.create": createHandler(deps),
    "notification_targets.update": updateHandler,
    "notification_targets.test": testHandler(deps),
    "notification_targets.delete": deleteHandler(deps),
  };
}
