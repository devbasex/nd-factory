import { join } from "node:path";
import type { Capacity } from "@nd-factory/contracts/capacity";
import { HEARTBEAT_REFUSALS_MAX, heartbeatRefusal, type HeartbeatRefusal } from "@nd-factory/contracts/machine-endpoint";
import type { ReasonDef } from "@nd-factory/contracts/reasons";
import { refusal } from "@nd-factory/contracts/refusal";
import { uuid } from "@nd-factory/contracts/rows/common";
import { z } from "zod";
import type { LogWriter } from "./logs.ts";
import { readTextOrNull, writeSmall } from "./state.ts";
import { sha256Hex } from "./tail.ts";

// 断られた・待たされた・減らされたことを、出した側の会話へ 1 回だけ知らせる（docs/nd-factory/refusal-rules.md の「理由を出す相手」）。
// 知らせた印（中身の要約値と理由）を状態ディレクトリに残すので、起き直した後に同じものを送り直しても、もう知らせない。
// 断られたことは、ハートビートで API にも知らせ、持ち主のフロントのセッションの欄に出す（#3830）。知らせるまでは印に残すので、起き直しても失わない。
// 承認を送る操作（run/approvals.ts）と、サブリポジトリの理由（sub-problems.ts）と、引継ぎ文書を送る操作（run/areas/session-handoffs.ts）と、API が断った要求（run/refused-requests.ts）が使う

type Refusal = z.infer<typeof refusal>;

const NOTICES_FILE = "refusal-notices.json";
/** 残す印の数。超えたら、最後に見たのが古いものから捨てる */
const MARKS_MAX = 1_000;

// unreported は、会話へ知らせて、API へまだ知らせていない断り。知らせた後と、断られたのでないときは無い
const mark = z.object({ session_id: z.string(), digest: z.string(), reason: z.string(), unreported: heartbeatRefusal.optional().catch(undefined) });
type Mark = z.infer<typeof mark>;

const RESULT_TEXTS: Readonly<Record<Refusal["result"], string>> = {
  refused: "断られました",
  held: "まだ通らず、待っています",
  reduced: "一部だけが通りました",
};
export const NEXT_TEXTS: Readonly<Record<Refusal["next"], string>> = {
  fix: "内容を直して、出し直してください",
  unblock: "妨げを取り除くと続くので、出し直さないでください",
  wait: "待てば続くので、出し直さないでください",
  update: "nd ランタイムを更新してください",
  register: "必要なものを登録するか接続してください",
  reduce: "数か量を減らして、出し直してください",
  none: "できることはありません",
};
const UNIT_TEXTS: Readonly<Record<Capacity["unit"], string>> = { items: "件", bytes: " バイト", MB: " MB", GB: " GB", percent: "%" };

const detailText = (detail: Refusal["detail"]): string => {
  if (detail === undefined) return "";
  if ("remaining" in detail) return `。通らなかった数は ${detail.remaining} 件`;
  const unit = UNIT_TEXTS[detail.unit];
  return `。今の値 ${detail.now}${unit}、上限 ${detail.limit}${unit}`;
};

/** 読む形。知らない項目は落とし、理由か数だけが読めないときは、そこを除いて伝える */
const received = z.object({ ...refusal.shape, reason: refusal.shape.reason.catch("unknown"), detail: refusal.shape.detail.catch(undefined) });

export type RefusalNotice = {
  /** 出した側のセッション */
  readonly sessionId: string;
  /** 出した側が付けた ID か、PR か Issue の番号。会話に出すのは、この 2 つの形のときだけ */
  readonly target?: string | number;
  /** 断られたものを表す決めた文。無ければ「出したもの」と出す。API の返しと出した中身から作らない */
  readonly what?: string;
  /** 出した中身。会話には出さず、要約値だけを残す */
  readonly content: string;
  /** API の返し */
  readonly answer: unknown;
  /** 何が起きたかと次にすることの文を、操作に合わせて替える。コードの中の決めた文だけを渡し、受け取った値は、形を確かめたリポジトリの名前のほかは混ぜない */
  readonly wording?: { readonly fact: string; readonly next: string };
};

/** told は知らせた、already は前に知らせてある、undelivered は会話へ置けなかった（次に送り直したときに知らせる）、unreadable は返しの形が違う */
type RefusalNoticeOutcome = "told" | "already" | "undelivered" | "unreadable";

export type RefusalNoticesDeps = {
  readonly dir: string;
  /** 契約の理由の表。ここに無いコードは、会話に出さない */
  readonly reasons: readonly Pick<ReasonDef, "code">[];
  /** セッションのオーガナイザーの会話へ置く。置けなければ偽 */
  readonly sendToOrganizer: (sessionId: string, text: string) => Promise<boolean>;
  readonly now: () => number;
  readonly logger: Pick<LogWriter, "warn">;
};

export type RefusalNotices = {
  tell(notice: RefusalNotice): Promise<RefusalNoticeOutcome>;
  /** 残した印を読む。前に起きていた間に API へ知らせ終えていない断りを、続けて知らせるために、起きたときに呼ぶ */
  load(): Promise<void>;
  /** 会話へ知らせて、API へまだ知らせていない断り。1 回のハートビートに載る数までを返す */
  unreported(): HeartbeatRefusal[];
  /** API が受けた断りを、知らせ終えたと覚える */
  reported(sent: readonly HeartbeatRefusal[]): Promise<void>;
};

export function createRefusalNotices({ dir, reasons, sendToOrganizer, now: clock, logger }: RefusalNoticesDeps): RefusalNotices {
  const path = join(dir, NOTICES_FILE);
  const codes = new Set(reasons.map(({ code }) => code));
  let marks: Mark[] | null = null;
  let tail: Promise<unknown> = Promise.resolve();

  const load = async (): Promise<Mark[]> => {
    try {
      return z.array(mark).parse(JSON.parse((await readTextOrNull(path)) ?? "[]"));
    } catch {
      // 読めなければ、同じ知らせがもう 1 回届くだけなので、無いものとして続ける
      logger.warn("refusal_marks_unreadable");
      return [];
    }
  };

  /** 会話へ入れる文。決めた文と、契約にある理由のコードと、数だけから作る */
  const textOf = ({ target, what, wording }: Pick<RefusalNotice, "target" | "what" | "wording">, { result, reason, next, detail }: Refusal): string => {
    const id = typeof target === "number" ? `（#${target}）` : uuid.safeParse(target).success ? `（ID: ${target}）` : "";
    const why = codes.has(reason) ? `理由のコードは ${reason}` : "理由は、この版の nd ランタイムでは読めません";
    const fact = wording?.fact ?? `このセッション${what === undefined ? "から出したもの" : `の${what}`}${id}は、${RESULT_TEXTS[result]}`;
    return `nd-factory: ${fact}。${why}${detailText(detail)}。次にすること: ${wording?.next ?? NEXT_TEXTS[next]}。`;
  };

  /** API へ知らせる形。会話と同じに、契約の表に無いコードは出さない。断られたのでないときと、セッションの ID の形でないときは無い */
  const reportOf = (sessionId: string, { result, reason, next }: Refusal): Pick<Mark, "unreported"> => {
    if (result !== "refused") return {};
    const { data } = heartbeatRefusal.safeParse({ session_id: sessionId, reason: codes.has(reason) ? reason : "unknown", next, told_at: new Date(clock()).toISOString() });
    return data === undefined ? {} : { unreported: data };
  };

  const tell = async ({ sessionId, content, answer, ...subject }: RefusalNotice): Promise<RefusalNoticeOutcome> => {
    const read = received.safeParse(answer).data;
    if (read === undefined) {
      logger.warn("refusal_unreadable", { session_id: sessionId });
      return "unreadable";
    }
    marks ??= await load();
    const seen = { session_id: sessionId, digest: sha256Hex(content), reason: read.reason };
    const isSeen = (m: Mark): boolean => m.session_id === seen.session_id && m.digest === seen.digest && m.reason === seen.reason;
    const before = marks.find(isSeen);
    const isTold = before !== undefined;
    // 会話へ置けてから印を残す。先に残すと、置けなかった理由がだれにも届かない
    if (!isTold && !(await sendToOrganizer(sessionId, textOf(subject, read)))) {
      logger.warn("refusal_undelivered", { session_id: sessionId });
      return "undelivered";
    }
    // 送り直されている間は捨てないよう、見たものを後ろへ動かす。満杯で書けなければメモリに持つ
    marks = [...marks.filter((m) => !isSeen(m)), before ?? { ...seen, ...reportOf(sessionId, read) }].slice(-MARKS_MAX);
    if (!isTold) await writeSmall(path, JSON.stringify(marks));
    return isTold ? "already" : "told";
  };

  // 印を読み書きするものは、1 つずつ順に扱う。同じものが並んで届いても 2 回知らせない
  const inTurn = async <T>(work: () => Promise<T>): Promise<T> => {
    const done = tail.then(work);
    tail = done.catch(() => undefined);
    return await done;
  };

  return {
    tell: async (notice) => await inTurn(async () => await tell(notice)),
    load: async () =>
      await inTurn(async () => {
        marks ??= await load();
      }),
    unreported: () => (marks ?? []).flatMap(({ unreported }) => unreported ?? []).slice(0, HEARTBEAT_REFUSALS_MAX),
    reported: async (sent) =>
      await inTurn(async () => {
        const keys = new Set(sent.map((one) => JSON.stringify(one)));
        marks = (marks ?? []).map(({ unreported, ...rest }) => (unreported === undefined || keys.has(JSON.stringify(unreported)) ? rest : { ...rest, unreported }));
        await writeSmall(path, JSON.stringify(marks));
      }),
  };
}
