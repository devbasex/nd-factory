import type { z } from "zod";
import {
  type Access,
  defineOperation,
  type DelegationKind,
  type Endpoint,
  type FeatureId,
  type IssueNumber,
  type MissionClosed,
  type OperationDef,
  type OperationInput,
  pendingShape,
  type PendingShape,
  type SuccessEnvelope,
} from "../operation.ts";

// 操作の表の行の印の組。印は packages/contracts/test/fixtures/operations-table.md の期待の表と照らす。
// 形を渡さない行は、要素と結果の形を形の未定にする（設計の決定 1）

export type PendingOperation<N extends string> = OperationDef<N, PendingShape, PendingShape>;

type Marks = Omit<OperationInput<string, PendingShape, PendingShape>, "name" | "item" | "result" | "owner">;

// 行に渡す形。要素と結果の形と、形に結びつく理由・見本・1 回だけ返す値の場所・1 件の読み出しの対象自身の ID の項目・
// 入力欄の形・書いた後の反映先・一覧の行自身の ID の項目・同じ対象の決まり・結果の照会の項目の名前・指紋に入れない項目
export type OperationShape<I extends z.ZodType = z.ZodType, R extends SuccessEnvelope = SuccessEnvelope> = Pick<
  OperationInput<string, I, R>,
  "item" | "result" | "reasons" | "examples" | "description_en" | "onceOnly" | "targetId" | "fields" | "after" | "rowId" | "sameTarget" | "resultOnlyField" | "secretFields"
>;

// 形を渡した行は形の決まった定義に、渡さない行は形の未定の定義になる
export type OperationRow<N extends string, S extends OperationShape | undefined> =
  S extends OperationShape<infer I, infer R> ? OperationDef<N, I, R> : PendingOperation<N>;

// 表の列の外から足す印（席の役割ごとの操作・冪等の鍵・全部か無か・要素ごとの人だけ・ミッションの証明に閉じるか・つないだタブに閉じるか・追加認証が要るか・アイテムに秘密の値を含むか・要求の中で外へ働きかけるか・定期の通信か・操作の記録に残す ID の項目）
export type ExtraMarks = Pick<Marks, "ownerOnly" | "idempotencyKey" | "allOrNothing" | "maxItems" | "humanOnly" | "missionClosed" | "closedInTab" | "stepUp" | "secretInput" | "syncOutbound" | "periodic" | "auditKeys">;

export const IDEMPOTENT = { idempotencyKey: true } as const satisfies ExtraMarks;
export const OWNER_ONLY = { ownerOnly: true } as const satisfies ExtraMarks;
export const OWNER_ONLY_IDEMPOTENT = { ...OWNER_ONLY, ...IDEMPOTENT } as const satisfies ExtraMarks;
// 要求の処理の中で外のサービスを呼び、取り消せない変化を起こす操作（docs/nd-factory/detail/api.md の「認証と主体」）
export const SYNC_OUTBOUND = { syncOutbound: true } as const satisfies ExtraMarks;
// 定期の通信の操作。付けるかの決まりは docs/nd-factory/detail/contracts.md の「定期の通信の印」
export const PERIODIC = { periodic: true } as const satisfies ExtraMarks;

// ミッションの証明に閉じる操作（docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）。path は本人が押すページ
export const missionClosed = (path: MissionClosed["path"], when: MissionClosed["when"] = "always"): { readonly missionClosed: MissionClosed } => ({ missionClosed: { when, path } });

// 手元の Chrome のつないだタブからは、開発者モードの接続でも呼べない操作（docs/nd-factory/local-browser.md の「開発者モード」）
export const CLOSED_IN_TAB = { closedInTab: true } as const satisfies ExtraMarks;
// 追加認証の要る操作（docs/nd-factory/mfa.md の「求める操作」）。ミッションの証明とつないだタブに閉じる印も要る
export const STEP_UP = { stepUp: true } as const satisfies ExtraMarks;

// 受け持つ子ごとの行の作り手。read・write・human は最後の引数に形を受け、無ければ形の未定の行を作る
export function ownedBy(owner: IssueNumber) {
  const row = <N extends string, S extends OperationShape | undefined>(name: N, marks: Marks, shape: S): OperationRow<N, S> => {
    const def =
      shape === undefined
        ? defineOperation({ name, ...marks, item: pendingShape(owner), result: pendingShape(owner), owner })
        : defineOperation({ name, ...marks, ...shape, owner });
    return def as OperationRow<N, S>;
  };
  const pending = <N extends string>(name: N, marks: Marks & Pick<OperationShape, "reasons">): PendingOperation<N> => row(name, marks, undefined);

  return {
    // 道具で、委任の read から呼べる読む操作
    read: <const N extends string, S extends OperationShape | undefined = undefined>(name: N, features: readonly FeatureId[], shape?: S): OperationRow<N, S> =>
      row(name, { features, access: "read", delegationKind: "read" }, shape as S),
    // 道具で、括弧の委任の種類から呼べる書く操作
    write: <const N extends string, S extends OperationShape | undefined = undefined>(
      name: N,
      features: readonly FeatureId[],
      kind: DelegationKind,
      extra: ExtraMarks = {},
      shape?: S,
    ): OperationRow<N, S> => row(name, { features, access: "write", delegationKind: kind, ...extra }, shape as S),
    // 人だけの書く操作。MCP では対になる読み出しの道具（mcpRead）だけを持つ
    human: <const N extends string, S extends OperationShape | undefined = undefined>(
      name: N,
      features: readonly FeatureId[],
      mcpRead: string,
      extra: ExtraMarks = {},
      shape?: S,
    ): OperationRow<N, S> => row(name, { features, access: "write", humanOnly: "always", mcpRead, ...extra }, shape as S),
    // 人だけの読む操作。本人の守りの状態のように、本人のログインだけに見せるもの
    humanRead: <const N extends string, S extends OperationShape | undefined = undefined>(
      name: N,
      features: readonly FeatureId[],
      mcpRead: string,
      extra: ExtraMarks = {},
      shape?: S,
    ): OperationRow<N, S> => row(name, { features, access: "read", humanOnly: "always", mcpRead, ...extra }, shape as S),
    // ランナー・手元のマシン向けの HTTP のルート
    self: <const N extends string>(endpoint: Exclude<Endpoint, "user">, name: N, access: Access, extra: Pick<ExtraMarks, "auditKeys" | "periodic"> & Pick<OperationShape, "reasons"> = {}): PendingOperation<N> =>
      pending(name, { endpoint, access, ...extra }),
  };
}
