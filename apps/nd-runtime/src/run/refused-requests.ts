import type { HeartbeatRequest, InputResult } from "@nd-factory/contracts/machine-endpoint";
import type { refusal } from "@nd-factory/contracts/refusal";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { z } from "zod";
import type { MachineRoute, Rejected } from "../client.ts";
import type { RefusalNotice, RefusalNotices } from "../refusal-notices.ts";
import { nextOfRejected, reasonCodeOf } from "../rejected-requests.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";

// API が断った要求（4xx）と、束で送った要求の中の断られた件を、出した側へ知らせる。操作ごとの知らせ先は、下の表の 1 か所に置く。要求の列（link.ts）が、断られるたびに呼ぶ
// （docs/nd-factory/refusal-rules.md の「理由を出す相手」、#3559）

type Reach =
  /** 運んだセッションの会話へ知らせる */
  | {
      readonly to: "conversation";
      /** 断られたもの。知らせの文に入れる */
      readonly what: string;
      /** 同じ中身かを見分ける値。無ければ、nd ランタイムがひとりでに送り続ける操作で、送るたびに中身が変わるので、操作と理由の組ごとに 1 回だけ知らせる */
      readonly content?: (body: unknown) => unknown;
      /** 中身を、セッションの AI が直せる */
      readonly isFixable?: true;
    }
  /** 待っているコンテナの中のコマンドが、結果として理由と次にすることを出す */
  | { readonly to: "command" }
  /** 承認の受付の結果（approval-intakes.ts）が、会話と `nd-approvals` の両方へ出す */
  | { readonly to: "approvals" }
  /** 出した側のセッションが無い。why はその理由 */
  | { readonly to: "none"; readonly why: string };

const COMMAND: Reach = { to: "command" };
const asIs = (body: unknown): unknown => body;
const none = (why: string): Reach => ({ to: "none", why });
const RECEIVES = none("PC 全体の受け取りの要求で、断られた時点では、どのセッションの分も運んでいない");
const FROM_SCREEN = none("持ち主がフロントで頼んだものの受け取りか結果で、セッションが出したものではない");
const OWN_PC = none("PC そのものの登録・鍵・更新・設定の控えの要求で、セッションが出したものではない");
const carried = (what: string): Reach => ({ to: "conversation", what });

/** nd ランタイムが送る操作の全部と、断られたときの知らせ先。操作を足して、ここに書かなければ型検査が落ちる */
export const REFUSAL_REACHES: Readonly<Record<MachineRoute, Reach>> = {
  "heartbeats/create": none("PC 全体の様子の知らせで、特定のセッションの分ではない"),
  "local_messages/create": carried("会話の記録の送信"),
  "local_inputs/list": RECEIVES,
  // 待たせている理由は、知らせで会話が動くだけでも変わるので、入力の ID だけで見分ける
  "local_input_results/create": { to: "conversation", what: "届いた文か回答を受け取った結果の送信", content: (body) => (body as { readonly results: readonly InputResult[] }).results.map(({ input_id }) => input_id) },
  "approvals/create": { to: "approvals" },
  "approval_answers/list": RECEIVES,
  "approval_answer_results/create": { to: "conversation", what: "承認への回答を実行へ渡せなかった結果の送信", content: asIs },
  "approval_triages/create": COMMAND,
  "session_instructions/list": RECEIVES,
  "session_reports/create": carried("セッションの状態の知らせ"),
  "session_secrets/list": carried("シークレットの受け取り"),
  "cloud_tokens/list": carried("クラウドの証明の受け取り"),
  "mission_tokens/create": carried("ミッションの証明の受け取り"),
  "connector_proofs/create": carried("コネクタの証明の受け取り"),
  "session_handoffs/create": { to: "conversation", what: "引継ぎ文書の写しの送信", content: asIs, isFixable: true },
  "session_handoffs/get": carried("引継ぎ文書の受け取り"),
  "acceptance_tests/create": carried("受け入れテストの一覧の送信"),
  "consultation_diffs/create": { to: "conversation", what: "push していない差分の送信", content: asIs, isFixable: true },
  "auth_logins/list": FROM_SCREEN,
  "auth_reports/create": FROM_SCREEN,
  "cloud_setups/list": FROM_SCREEN,
  "cloud_setup_reports/create": FROM_SCREEN,
  "runtime_updates/create": OWN_PC,
  "ndf_setting_reports/create": carried("ndf設定の読み取りの送信"),
  "ndf_settings/list": FROM_SCREEN,
  "ndf_setting_results/create": FROM_SCREEN,
  "secret_checks/list": FROM_SCREEN,
  "secret_checks/update": FROM_SCREEN,
  "secret_scans/list": FROM_SCREEN,
  "secret_scans/update": FROM_SCREEN,
  "secret_transfers/list": FROM_SCREEN,
  "secret_transfers/deliver": FROM_SCREEN,
  "secret_transfer_plans/create": COMMAND,
  "setting_plans/create": COMMAND,
  "run_talk_messages/create": carried("実行の会話の記録の送信"),
  "session_messages/create": COMMAND,
  "session_messages/get": COMMAND,
  "browser_connections/create": COMMAND,
  "browser_connections/get": COMMAND,
  "feature_usage/get": COMMAND,
  "settings_backups/get": OWN_PC,
  "settings_backups/update": OWN_PC,
  "receiving_keys/create": OWN_PC,
  "receiving_keys/list": carried("再開用のコピーの受け取り先の確かめ"),
  "session_carries/create": carried("再開用のコピーの送信"),
  "session_carries/complete": carried("再開用のコピーの送り終わりの知らせ"),
  "session_carries/claim": carried("移ってきたセッションを始めてよいかの確かめ"),
  "session_carries/get": carried("再開用のコピーの受け取り"),
  "session_carries/settle": carried("再開用のコピーを受け取り終えた知らせ"),
  "detach_changes/update": OWN_PC,
  "registrations/delete": OWN_PC,
};

/** 断られた要求 1 つ。sessions は、運んだセッション（コンテナ）の ID */
export type RefusedRequest = {
  readonly route: MachineRoute;
  readonly body: unknown;
  readonly sessions: readonly string[];
  /** 要求ごと断られた返しか、束の中の 1 件が断られた結果 */
  readonly failed: Rejected | RefusedItem;
};

type RefusedItem = z.infer<typeof refusal>;

/** 件ごとに結果が返る束の操作と、送った件の並びの項目。`nd-approvals` の返しは、件ごとの結果をコマンドが出すので入れない */
const BATCH_KEYS: Readonly<Partial<Record<MachineRoute, string>>> = {
  "local_input_results/create": "results",
  "approval_answer_results/create": "results",
  "session_reports/create": "reports",
  "auth_reports/create": "reports",
  "secret_scans/update": "scans",
  "ndf_setting_results/create": "results",
};

/** 受けられた束の応答から、断られた件を、その 1 件だけを送って断られた要求の形で取り出す。sessions は、件ごとの運んだセッション */
export function refusedItems(route: MachineRoute, body: unknown, answer: unknown, sessions: readonly (string | null)[]): RefusedRequest[] {
  const key = BATCH_KEYS[route];
  if (key === undefined) return [];
  const items = (body as Readonly<Record<string, readonly unknown[]>>)[key] ?? [];
  const { results, refused_pulls: pulls = [] } = answer as { readonly results: readonly (string | RefusedItem)[]; readonly refused_pulls?: readonly RefusedItem[] };
  const refused = results.flatMap((failed, at): RefusedRequest[] => {
    if (typeof failed === "string") return [];
    const session = sessions[at] ?? null;
    return [{ route, body: { [key]: [items[at]] }, sessions: session === null ? [] : [session], failed }];
  });
  return [...refused, ...pulls.map((failed) => ({ route, body, sessions: [], failed }))];
}

export function createRefusedRequests({ log, signal }: Pick<RunBase, "log" | "signal">, { tell: tellRefusal, unreported, reported }: Omit<RefusalNotices, "load">) {
  /** まだ会話へ置けていない知らせ。同じ知らせは 1 つにまとめる */
  const waiting = new Map<string, RefusalNotice>();

  /** 終わりは待たず、会話の送信を止めない。同じ知らせを並べて試しても、知らせる部品が 1 回にする */
  const deliver = async (isDue: (sessionId: string) => boolean): Promise<void> => {
    for (const [key, notice] of [...waiting]) {
      if (!isDue(notice.sessionId)) continue;
      try {
        if ((await tellRefusal(notice)) !== "undelivered") waiting.delete(key);
      } catch {
        // 残しておき、次のハートビートの後にまた試す
        if (signal?.aborted !== true) log("refusal_undelivered", { session_id: notice.sessionId });
      }
    }
  };

  return {
    /** 要求か、束の中の 1 件が断られた */
    refused({ route, body, sessions, failed }: RefusedRequest): void {
      const reach = REFUSAL_REACHES[route];
      // 要求ごと断られたことは、要求の列が残す
      if ("result" in failed) log("item_refused", { ...(sessions[0] === undefined ? {} : { session_id: sessions[0] }), operation: route, reason: failed.reason });
      if (reach.to !== "conversation") return;
      // 開発コンテナの会話へは、持ち主が許していないことがあるので置かない
      const told = new Set(sessions.filter(isSessionContainer));
      const answer = "result" in failed ? failed : { result: "refused", reason: reasonCodeOf(failed), next: reach.isFixable === true ? nextOfRejected(failed) : "none" };
      const { reason } = answer;
      const content = JSON.stringify([route, reach.content?.(body) ?? null]);
      for (const sessionId of told) waiting.set(JSON.stringify([sessionId, reason, content]), { sessionId, what: reach.what, content, answer });
      void deliver((id) => told.has(id));
    },
    area: {
      // 会話へ知らせた断りを、持ち主のフロントにも出すために API へ知らせる（#3830）
      heartbeat: (): Partial<HeartbeatRequest> => {
        const refusals = unreported();
        return refusals.length === 0 ? {} : { session_refusals: refusals };
      },
      // 会話がまだ無いか、置けなかったものを、動いているセッションにだけ試し直す
      reported: ({ containers, session_refusals: sent = [] }: HeartbeatRequest): void => {
        // 覚えたことを書けなくても、起き直した後にもう 1 回届くだけで、API が 1 つにまとめる
        if (sent.length > 0) void reported(sent);
        const running = new Set<string>(containers?.sessions?.flatMap(({ session_id, state }) => (state === "running" ? [session_id] : [])));
        void deliver((id) => running.has(id));
      },
    } satisfies RunArea as RunArea,
  };
}
