import { join } from "node:path";
import type { HeartbeatRequest, HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { FRONT_RECORDS_MAX } from "@nd-factory/contracts/rows/local/front-watches";
import { type Reading, readingOf } from "@nd-factory/core/reading";
import { z } from "zod";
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

const readLogged = async (path: string): Promise<Reading<RecordIds>> =>
  await readingOf(async () => {
    const text = await readTextOrNull(path);
    return text === null ? null : (z.array(z.string()).parse(JSON.parse(text)) as RecordIds);
  });

export async function createArea({ base: { dir, logger }, approvals, inputs }: Pick<RunContext, "base" | "approvals" | "inputs">): Promise<RunArea> {
  const path = join(dir, RECORDS_FILE);
  const reading = await readLogged(path);
  // 読めなくても止めない。受け取ったと返す前の記録が、もう 1 行残りうるだけである
  if (reading.kind === "unreadable") logger.warn("front_records_unreadable");
  let logged: RecordIds = reading.kind === "found" ? reading.value : [];
  /** 最後の応答に載っていて、ログに残した記録 */
  let taken: RecordIds = [];

  const fix = (wanted: FrontFix): void => {
    if (wanted.kind === "material") approvals.resendMaterial({ container_id: wanted.session_id, digest: wanted.digest });
    else if (wanted.kind === "waiting") approvals.resendWaiting();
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
      ...(taken.length === 0 ? {} : { front_records_taken: taken }),
    }),
    heard: ({ front_fixes_wanted = [], front_records = [] }) => {
      front_fixes_wanted.forEach(fix);
      take(front_records);
    },
  };
}
