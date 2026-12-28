import { z } from "zod";
import { idOf } from "../../ids.ts";
import { utcDateTime } from "../../values.ts";
import { uuid } from "../common.ts";
import { SESSION_CONTAINERS_MAX } from "./session-containers.ts";

// PC を休ませた印・止める途中の進み・止める指示

// 利用者が PC を休ませた印（pc-stop.md の「止めた印」）。正本は PC の状態ディレクトリの stop.json で、ハートビートには同じ形の写しを載せる。
// kind は休ませる・終了する・切り離す、generation は印を書き換えるたびに 1 つ進める世代、from はどこから止めたか、sessions はこの操作で止めたセッション（戻すときに起こすのはこれだけ）、
// phase は止めている途中・止め終えた・戻している途中（starting。サーバーが sessions の再開を受けるまで）、left は止まったと確かめられなかったコンテナの名前。
// 操作せずに止まった（突然の停止・Docker の終了・OS の終了）後の再開も、from が os の starting で頼む。broken は、起こす前の確かめで壊れたリポジトリが見つかり、起こさないセッション（写しだけが持つ）
const MACHINE_STOP_LEFT_MAX = SESSION_CONTAINERS_MAX + 1;
/** 壊れたリポジトリの一覧の上限と、作業場所からの相対の場所の長さの上限 */
export const BROKEN_REPOSITORIES_MAX = 16;
export const BROKEN_REPOSITORY_NAME_MAX = 200;
const brokenSession = z.strictObject({ session_id: idOf("ses"), repositories: z.array(z.string().min(1).max(BROKEN_REPOSITORY_NAME_MAX)).min(1).max(BROKEN_REPOSITORIES_MAX) });
export const machineStopMark = z.strictObject({
  kind: z.enum(["rest", "quit", "detach"]),
  generation: z.int().min(1),
  stopped_at: utcDateTime,
  from: z.enum(["front", "pc", "os"]),
  sessions: z.array(idOf("ses")).max(SESSION_CONTAINERS_MAX),
  phase: z.enum(["stopping", "stopped", "starting"]),
  left: z.array(z.string().min(1).max(128)).max(MACHINE_STOP_LEFT_MAX),
  broken: z.array(brokenSession).max(SESSION_CONTAINERS_MAX).optional(),
});
export type MachineStopMark = z.infer<typeof machineStopMark>;
// 止める途中の進み（pc-stop.md の「安全に止める順」）。step は支度の段階、git は終わるのを待っている Git のコマンド（引数は秘密を含みうるので、サブコマンドまで）、
// commits は止め始めに数えた push していないコミットの数（まだか、数えられなければ null）。failed は、最後に受けた操作を終えられなかった（Docker を呼べないなど）
export const machineStopStep = z.enum(["settle", "handoff", "push", "stop"]);
export const machineStopProgress = z.strictObject({
  sessions: z
    .array(z.strictObject({ session_id: idOf("ses"), step: machineStopStep, git: z.string().regex(/^git( [a-z][a-z0-9-]{0,39})?$/).nullable(), commits: z.int().min(0).nullable() }))
    .max(SESSION_CONTAINERS_MAX),
  failed: z.boolean(),
});
export type MachineStopProgress = z.infer<typeof machineStopProgress>;
// フロントから受けた操作。rest は休ませる、quit は nd-factory を終了する（どちらも force は今すぐ止める）、start は戻す。quit は、機能 machine_quit を知らせる版の PC にだけ渡す。start は、押したときに見えていた印の世代（generation）を持ち、PC の印と同じときだけ行う
export const machineStopOrder = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["rest", "quit"]), order_id: uuid, force: z.boolean() }),
  z.strictObject({ kind: z.literal("start"), order_id: uuid, generation: z.int().min(1) }),
]);
export type MachineStopOrder = z.infer<typeof machineStopOrder>;
