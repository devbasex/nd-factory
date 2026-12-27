import { z } from "zod";
import { idOf } from "../../ids.ts";
import { localEnvGateKey, localEnvRequest, localEnvStatus } from "../../rows/local/local-envs.ts";

// ローカル検証環境の頼みと状態の受け渡し（#2947。docs/nd-factory/detail/local-environments.md の「nd ランタイムとの受け渡し」）

// 1 回のハートビートで受け渡す検証環境の数。プロジェクトと所有PC の組に 1 つなので、1 台のプロジェクトの数に当たる
export const LOCAL_ENVS_MAX = 100;

// 検証環境 1 つの今の状態。消し終えたら env を null にする。合言葉（gate_key）は、動いているときだけ入れる
export const localEnvReport = z.strictObject({ project_id: idOf("prj"), env: localEnvStatus.strip().extend({ gate_key: localEnvGateKey.nullable() }).nullable() });
export type LocalEnvReport = z.infer<typeof localEnvReport>;

// 本人の頼み。nd ランタイムは、済んだら（起動できなかったときも）同じ値を結果として返す。時刻まで照らすので、後から来た別の頼みは消えない
export const localEnvAsk = z.strictObject({ project_id: idOf("prj"), ...localEnvRequest.shape });
export type LocalEnvAsk = z.infer<typeof localEnvAsk>;
