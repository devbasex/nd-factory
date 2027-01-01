import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { type AccountGroupRef, accountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { z } from "zod";

// コネクタをつなぐ流れの、相手の許可のページへ移ってから「プラグイン」のページか、Google につなぐページ（docs/nd-factory/google-connection.md の「つなぐ流れ」）へ戻るまでに要る値（docs/nd-factory/connector-connections.md の「接続の操作」）。
// このタブの sessionStorage にだけ置き、ページが受け取った時に消す。認可コードは、検証の値をサーバーだけが持つので、フロントに残っても token に替えられない

/** @internal */
export const CONNECTOR_FLOW_KEY = "nd.connector";

// refused は相手のページで断ったか、相手が断った。lost は、このタブで始めた記録と合わない
const returned = z.union([z.strictObject({ state: z.string(), code: z.string(), iss: z.string().optional() }), z.strictObject({ failed: z.enum(["refused", "lost"]) })]);
export type ConnectorReturn = z.infer<typeof returned>;

// group は、始めたときに選んでいたアカウントグループ。戻った後に同じものを選んだ状態にする。host は、自分で足したコネクタの相手のホスト。team は、Google につなぐページから始めたときの、そのページのチーム
const flow = z.strictObject({ connector: z.string(), host: z.string().optional(), state: z.string(), group: accountGroupRef.optional(), team: z.string().optional(), returned: returned.optional() });
type ConnectorFlow = z.infer<typeof flow>;
type FlowStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** このタブの流れの値を消す。サインアウトも呼ぶ */
export function forgetConnectorFlow(storage: Pick<Storage, "removeItem">): void {
  storage.removeItem(CONNECTOR_FLOW_KEY);
}

function readFlow(storage: FlowStorage): ConnectorFlow | null {
  try {
    return flow.safeParse(JSON.parse(storage.getItem(CONNECTOR_FLOW_KEY) ?? "null")).data ?? null;
  } catch {
    return null;
  }
}

/** 相手の許可のページへ移る直前に呼ぶ */
export function saveConnectorFlow(storage: FlowStorage, started: { connector: string; host?: string; state: string; group?: AccountGroupRef; team?: string }): void {
  storage.setItem(CONNECTOR_FLOW_KEY, JSON.stringify(started satisfies ConnectorFlow));
}

/** 相手からの戻り（CONNECTOR_RETURN_PATH）の検索の値を保存する。起動が URL を置き換える前に呼ぶ。返すのは、Google につなぐページから始めたときの、そのページのチーム。「プラグイン」のページから始めたか、記録が無ければ null */
export function keepConnectorReturn(storage: FlowStorage, search: string): string | null {
  const params = new URLSearchParams(search);
  const started = readFlow(storage);
  const keep = (value: ConnectorReturn) => {
    storage.setItem(CONNECTOR_FLOW_KEY, JSON.stringify({ ...(started ?? { connector: "", state: "" }), returned: value } satisfies ConnectorFlow));
    return started?.team ?? null;
  };
  if (started === null || params.get("state") !== started.state) return keep({ failed: "lost" });
  const code = params.get("code");
  if (code === null || code === "" || params.has("error")) return keep({ failed: "refused" });
  const iss = params.get("iss");
  return keep({ state: started.state, code, ...(iss === null ? {} : { iss }) });
}

/** 戻りが受け取りを待っている間の、始めたときに選んでいたアカウントグループ。無ければ null。team は、読むのが Google につなぐページなら、そのチーム */
export function returnedGroup(storage: FlowStorage, team?: string): AccountGroupRef | null {
  const now = readFlow(storage);
  return now?.returned === undefined || now.team !== team ? null : (now.group ?? null);
}

/** 戻りを 1 度だけ受け取る。認可コードは 1 回しか使えないため、渡したら消す。connector は始めた種類で、自分で足したコネクタか、分からなければ null。host は、自分で足したコネクタだけが持つ。team は、受け取るのが Google につなぐページなら、そのチーム。ほかのページから始めた戻りは渡さない */
export function takeConnectorReturn(storage: FlowStorage, team?: string): { readonly connector: string | null; readonly host?: string | undefined; readonly returned: ConnectorReturn } | null {
  const now = readFlow(storage);
  if (now?.returned === undefined || now.team !== team) return null;
  forgetConnectorFlow(storage);
  return { connector: CONNECTORS.some(({ id }) => id === now.connector) ? now.connector : null, host: now.host, returned: now.returned };
}
