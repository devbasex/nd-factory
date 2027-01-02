import { z } from "zod";
import { utcDateTime } from "../../values.ts";

// nd ランタイムの更新の様子

// nd ランタイムの更新（#700。runtime-update.md の「フロントからの更新」）の段階。requested は持ち主がフロントで求めてまだ PC が始めていない、
// fetching は取得・verifying は確認・replacing は入れ替え・restarting は起き直しと再接続、succeeded と failed は終わり
export const runtimeUpdatePhase = z.enum(["requested", "fetching", "verifying", "replacing", "restarting", "succeeded", "failed"]);
export type RuntimeUpdatePhase = z.infer<typeof runtimeUpdatePhase>;
// 更新できなかった理由。fetch_failed は取得できない、signature_invalid と digest_mismatch は確かめられず入れなかった、
// version_refused は署名は合うが、古いなど版の条件で入れなかった（これができる前の記録は signature_invalid）、
// node_missing は常駐サービスの使う node が無い、start_failed は新しい版が動かず入れ替えなかった、replace_failed はファイルを置けない、
// rolled_back は入れ替えた後に起きられず前の版へ戻した、not_installed は決まった場所に置かれた nd ランタイムで動いていない
export const runtimeUpdateProblem = z.enum(["fetch_failed", "signature_invalid", "version_refused", "digest_mismatch", "node_missing", "start_failed", "replace_failed", "rolled_back", "not_installed"]);
export type RuntimeUpdateProblem = z.infer<typeof runtimeUpdateProblem>;
// 同梱の Node.js へ移れなかった理由（#2114。runtime-split.md の「1 段目: 同梱の Node.js へ移る」）。fetch_failed は配布物を取得できない、
// digest_mismatch は中身が束ねた SHA-256 と違う、start_failed は同梱の Node.js がこの PC で動かない、replace_failed はファイルを置けない、
// service_missing は書き替える常駐サービスの設定が無い、rolled_back は移った後に応答を受けず前の形へ戻した
export const nodeSwitchProblem = z.enum(["fetch_failed", "digest_mismatch", "start_failed", "replace_failed", "service_missing", "rolled_back"]);
export type NodeSwitchProblem = z.infer<typeof nodeSwitchProblem>;
// 起動の設定を利用者が自分で管理している PC（#2202）。node_path は、設定の Node.js を替える先（動くと確かめた同梱の Node.js）。
// すでに同梱の Node.js で動いているか、まだ置けていなければ null
export const machineOwnService = z.object({ node_path: z.string().min(1).max(4096).nullable() });
export type MachineOwnService = z.infer<typeof machineOwnService>;
// version は入れる（入れた）版。started_at はこの更新を始めた時刻、at は段階が最後に変わった時刻
export const runtimeUpdate = z.object({
  phase: runtimeUpdatePhase,
  version: z.string().min(1).max(64),
  problem: runtimeUpdateProblem.optional(),
  started_at: utcDateTime,
  at: utcDateTime,
});
export type RuntimeUpdate = z.infer<typeof runtimeUpdate>;
