import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { useRef, useState } from "react";
import { askCookies, type CookiesRefusal } from "../../app/browser-extension.ts";
import { saveConnectorFlow } from "../../app/connector-flow.ts";
import type { OneItem } from "../../app/operations.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { type SettingsAction, usePressed } from "./settings-action.ts";

// コネクタをつなぐ操作（docs/nd-factory/connector-connections.md の「ページ」）。「プラグイン」のページと、「承認待ち・問い合わせ」の認証の依頼が使う。
// 相手の許可のページからの戻りは、どちらから始めても「プラグイン」のページが受け取る

// 共通の文では、つなぐ操作で何が起きたかが伝わらない理由
const REFUSED: Readonly<Partial<Record<string, MessageKey>>> = {
  feature_disabled: "screens.connectors.refused.disabled",
};
export const connectRejectedKey = (_status: number, reason: string): MessageKey => REFUSED[reason] ?? reasonKey(reason);

/** 本人の Chrome からログインを受け取れなかったときの文。empty は、サービスの Cookie が 1 つも無い */
const LOGIN_REFUSED: Readonly<Record<CookiesRefusal | "empty", MessageKey>> = {
  missing: "screens.connectors.login.missing",
  outdated: "screens.connectors.login.outdated",
  failed: "screens.connectors.login.failed",
  empty: "screens.connectors.login.empty",
};

export const connectorTypeOf = (connector: string) => CONNECTORS.find(({ id }) => id === connector);

/** サービスの名前。自分で足したコネクタは、送る先のホストを出す。宣言から外れた種類は、ID のまま出す */
export const serviceNameOf = ({ connector, host }: { readonly connector: string; readonly host?: string | null }, locale: "ja" | "en"): string => host ?? connectorTypeOf(connector)?.name[locale] ?? connector;

/** 押した操作の送信と、結果を出す行。onPress は、押すたびに送る前に呼ぶ */
export function usePressing(sent: SettingsAction, onPress?: () => void) {
  const { run, recheck } = usePressed(sent);
  // 認可コードは秘密の値なので、結果の分からない記録に残らず、書き込みの部品は送り直せない。戻りの分は、ここで覚えた値で送り直す
  const resend = useRef<(() => void) | null>(null);
  // 拡張機能の答えを待つ間も、続けて押させない
  const [asking, setAsking] = useState(false);
  const action: SettingsAction = { ...sent, busy: sent.busy || asking, recheck: () => (resend.current ?? recheck)() };
  const [at, setAt] = useState<string | null>(null);
  const press = (where: string | null, go: () => void) => {
    onPress?.();
    resend.current = null;
    setAt(where);
    go();
  };
  return { sent, run, resend, setAsking, action, at, setAt, press };
}
export type Pressing = ReturnType<typeof usePressing>;

/** つなぐ相手。つなぎ直すなら接続の ID、新しくつなぐなら入れるチーム */
type Target = { connection_id: string } | { team_id: string };
/** つなぐサービス。host は、自分で足したコネクタだけが持つ */
type Service = { connector: string; name: string; host?: string | null };

/** 本人の Chrome からログインを受け取って送る */
async function takeLogin({ sent, run, resend, setAsking }: Pressing, { connector, name }: Service, target: Target, onConnected?: () => void): Promise<void> {
  const params = { name };
  setAsking(true);
  sent.setNote(null);
  const cookies = await askCookies(connector).finally(() => setAsking(false));
  const refusal = typeof cookies === "string" ? cookies : cookies.length === 0 ? "empty" : null;
  if (refusal !== null) return sent.setNote({ key: LOGIN_REFUSED[refusal], alert: true, params });
  const values = { connector, cookies, ...target };
  const done = { key: "screens.connectors.connected", params } as const;
  run("connections.login", values, { ids: {} }, done, onConnected);
  resend.current = () => sent.runAnew("connections.login", values, { ids: {} }, done, onConnected);
}

/** 相手の許可のページへ移る。種類と相手のホストは、戻ったときに相手の名前を出すために残す */
export const leaveToConnect = ({ run, press }: Pressing, where: string, { connector, name, host }: Service, values: ({ connector: string } & Target) | { url: string; team_id: string }): void =>
  press(where, () =>
    run("connections.create", values, { ids: {} }, { key: "screens.connectors.leaving", params: { name } }, (item) => {
      const { state, authorize_url } = item as OneItem<"connections.create">;
      saveConnectorFlow(window.sessionStorage, { connector, ...(typeof host === "string" ? { host } : {}), state });
      window.location.assign(authorize_url);
    }),
  );

/** つなぐか、つなぎ直す。相手の許可のページへ移るか、ログインの型なら、この Chrome からログインを受け取る。onConnected は、移らずにつながったときに呼ぶ */
export function startConnecting(pressing: Pressing, where: string, service: Service, target: Target, onConnected?: () => void): void {
  const { connector } = service;
  if (connectorTypeOf(connector)?.type === "login") pressing.press(where, () => void takeLogin(pressing, service, target, onConnected));
  else leaveToConnect(pressing, where, service, { connector, ...target });
}
