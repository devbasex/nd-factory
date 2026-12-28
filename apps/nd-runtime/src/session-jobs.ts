import { SESSION_JOBS, type SessionJobName, type SessionJobParams, type SessionJobResult, type SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { SessionJobsDeps } from "./session-jobs/area.ts";
import * as auth from "./session-jobs/auth.ts";
import * as carries from "./session-jobs/carries.ts";
import * as devContainers from "./session-jobs/dev-containers.ts";
import * as editor from "./session-jobs/editor.ts";
import * as queues from "./session-jobs/queues.ts";
import * as sessions from "./session-jobs/sessions.ts";

// セッションの仕事（docs/nd-factory/runtime-split.md の「3 で作った形」）。セッションの中身を読む仕事と、答えを渡す仕事を、名前と形の決まった頼みにそろえる。
// 同じ実装を、nd ランタイムのコンテナの部分と、コンテナの部分が動かない間の本体が使う。違うのは、コンテナの中でコマンドを打つ実行器と、Docker の決めた操作の頼み方だけ。
// 実装は、機能のまとまりごとに session-jobs/ のファイルが持つ

export const createSessionJobs = (deps: SessionJobsDeps): SessionJobs => ({
  ...auth.createJobs(deps),
  ...carries.createJobs(deps),
  ...devContainers.createJobs(deps),
  ...editor.createJobs(deps),
  ...queues.createJobs(deps),
  ...sessions.createJobs(deps),
});

/** 仕事を頼む相手。nd ランタイムのコンテナの通り道（runtime-container.ts） */
export type JobPart = {
  /** 通り道が開いていて、コンテナの部分が、行える仕事としてこの名前を名乗ったか */
  works(name: SessionJobName): boolean;
  /** 仕事を 1 つ頼む。結果の形は確かめてある。答えを受けられなければ投げる */
  work<N extends SessionJobName>(name: N, params: SessionJobParams<N>): Promise<SessionJobResult<N>>;
};

/** 答えを受けられなくても、本体の中の実装でやり直さない仕事（session-jobs/area.ts の `UnknownResults`） */
const UNKNOWN_RESULTS: { readonly [N in SessionJobName]?: SessionJobResult<N> } = {
  ...auth.UNKNOWN_RESULTS,
  ...carries.UNKNOWN_RESULTS,
  ...devContainers.UNKNOWN_RESULTS,
  ...editor.UNKNOWN_RESULTS,
  ...queues.UNKNOWN_RESULTS,
  ...sessions.UNKNOWN_RESULTS,
};

/** 始めた側だけが中身を持つ仕事の、コンテナの部分にだけ頼む口。`names` のどれかを行えなければ null */
export function partJobs<N extends SessionJobName>(part: JobPart, names: readonly N[]): Pick<SessionJobs, N> | null {
  if (!names.every((name) => part.works(name))) return null;
  return Object.fromEntries(names.map((name) => [name, async (params: SessionJobParams<N>) => await part.work(name, params)])) as unknown as Pick<SessionJobs, N>;
}

/** コンテナの部分が名乗った仕事は、通り道が開いている間はそちらに頼む。名乗らない仕事と、開いていないか答えを受けられない仕事は、本体の中の実装（`local`）で行う */
export function delegateJobs(part: JobPart, local: SessionJobs): SessionJobs {
  const delegate = <N extends SessionJobName>(name: N) => async (params: SessionJobParams<N>): Promise<SessionJobResult<N>> => {
    if (part.works(name)) {
      try {
        return await part.work(name, params);
      } catch {
        // 失敗は通り道の側が記録する。次の仕事は、通り道が開いていればまたコンテナの部分に頼む
        const unknown = UNKNOWN_RESULTS[name];
        if (unknown !== undefined) return unknown as SessionJobResult<N>;
      }
    }
    return await local[name](params);
  };
  return Object.fromEntries((Object.keys(SESSION_JOBS) as SessionJobName[]).map((name) => [name, delegate(name)])) as unknown as SessionJobs;
}
