import { join } from "node:path";
import { FRONT_DIGEST_VERSION, queueDigest, statusDigest } from "@nd-factory/contracts/front-states";
import { FRONT_STATUS_DIGESTS_MAX, type HeartbeatRequest, type HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer, SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { FRONT_RECORDS_MAX } from "@nd-factory/contracts/rows/local/front-watches";
import { type Reading, readingOf } from "@nd-factory/core/reading";
import { z } from "zod";
import { keyOf } from "../../conversations.ts";
import { readTextOrNull, writeSmall } from "../../state.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の、nd ランタイムの側。材料をハートビートに載せ、直しの頼みに応え、記録を診断のログに残す。
// 応えるのは読み直しと送り直しだけで、承認・回答・取り下げは行わない

/** ログに残した記録の ID。起き直した後に同じ記録が届いても、2 行にしない */
const RECORDS_FILE = "front-records.json";
/** サーバーが持つ記録の上限の 2 倍。受け取ったと返す前の記録を忘れない */
const LOGGED_MAX = FRONT_RECORDS_MAX * 2;

type FrontFix = NonNullable<HeartbeatResponse["front_fixes_wanted"]>[number];
type FrontRecord = NonNullable<HeartbeatResponse["front_records"]>[number];
type RecordIds = NonNullable<HeartbeatRequest["front_records_taken"]>;
type Digests = NonNullable<HeartbeatRequest["front_digests"]>;

const readLogged = async (path: string): Promise<Reading<RecordIds>> =>
  await readingOf(async () => {
    const text = await readTextOrNull(path);
    return text === null ? null : (z.array(z.string()).parse(JSON.parse(text)) as RecordIds);
  });

/** 最後に読んだ会話の状態と計画の要約値。会話を送らない設定では、送らない会話の状態を載せない */
function digestsOf({ base: { muted }, readings, notices, queues }: Pick<RunContext, "base" | "readings" | "notices" | "queues">): Digests {
  // プロセスの無くなった会話の状態は、サーバーから先に消えうる
  const live = new Set(readings.reportedAll().filter((notice) => !notices.isGone(notice)).map(notices.noticeKey));
  const statuses = muted ? [] : (readings.containerScan?.statuses ?? []).filter(({ containerId, sessionId }) => isSessionContainer(containerId) && live.has(keyOf(containerId, sessionId)));
  const plans = [...queues.all()];
  const isCut = statuses.length > FRONT_STATUS_DIGESTS_MAX || plans.length > SESSION_CONTAINERS_MAX;
  return {
    version: FRONT_DIGEST_VERSION,
    statuses: statuses.slice(0, FRONT_STATUS_DIGESTS_MAX).map(({ item }) => ({ container_id: item.container_id, session_id: item.session_id, digest: statusDigest(item.status) })) as Digests["statuses"],
    queues: plans.slice(0, SESSION_CONTAINERS_MAX).map(([session_id, queue]) => ({ session_id, digest: queueDigest(queue) })) as Digests["queues"],
    ...(isCut ? { partial: true } : {}),
  };
}

export async function createArea(context: Pick<RunContext, "base" | "approvals" | "inputs" | "readings" | "notices" | "queues">): Promise<RunArea> {
  const { base: { dir, logger, status }, approvals, inputs, readings, queues } = context;
  const path = join(dir, RECORDS_FILE);
  const reading = await readLogged(path);
  // 読めなくても止めない。受け取ったと返す前の記録が、もう 1 行残りうるだけである
  if (reading.kind === "unreadable") logger.warn("front_records_unreadable");
  let logged: RecordIds = reading.kind === "found" ? reading.value : [];
  /** 最後の応答に載っていて、ログに残した記録 */
  let taken: RecordIds = [];
  /** 頼まれた、会話の状態と計画の送り直し。応答を受けた回の分を送り終えたと覚えた後に当て、次の回で送る */
  const resends: (() => void)[] = [];

  const fix = (wanted: FrontFix): void => {
    if (wanted.kind === "material") approvals.resendMaterial({ container_id: wanted.session_id, digest: wanted.digest });
    else if (wanted.kind === "waiting") approvals.resendWaiting();
    else if (wanted.kind === "state") resends.push(() => readings.resendStatuses(wanted.session_id));
    else if (wanted.kind === "queue") resends.push(() => queues.resend(wanted.session_id));
    else if (wanted.of === "input") inputs.resend(wanted.id);
    else approvals.resendResult(wanted.id);
  };
  /** 記録を 1 行ずつ残す。書けなかったものは、受け取ったと返さずに、次に届いたときに書く */
  const take = (records: readonly FrontRecord[]): void => {
    const fresh: RecordIds = [];
    for (const { record_id, ...fields } of records) {
      if (logged.includes(record_id)) continue;
      // base.log は同じ種類の行を 1 分に 1 回までにするので、使わない
      logger.info("front_checked", fields);
      if (!logger.failed()) fresh.push(record_id);
    }
    taken = records.map(({ record_id }) => record_id).filter((id) => logged.includes(id) || fresh.includes(id));
    if (fresh.length === 0) return;
    // 届き続けている記録を、先に忘れない
    logged = [...logged.filter((id) => !taken.includes(id)), ...taken].slice(-LOGGED_MAX);
    void writeSmall(path, JSON.stringify(logged));
  };

  return {
    heartbeat: () => ({
      front_unsettled: { inputs: inputs.unsettled(), answers: approvals.unsettled() },
      ...(status.paused ? {} : { front_digests: digestsOf(context) }),
      ...(taken.length === 0 ? {} : { front_records_taken: taken }),
    }),
    heard: ({ front_fixes_wanted = [], front_records = [] }) => {
      front_fixes_wanted.forEach(fix);
      take(front_records);
    },
    reported: () => {
      for (const resend of resends.splice(0)) resend();
    },
  };
}
