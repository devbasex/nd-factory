import { useContext, useState } from "react";
import { MeScreen, type SelfSource } from "../../screens/me.tsx";
import { SELF_OFFLINE } from "../boot.ts";
import { routeClientOf } from "../operations.ts";
import type { ScreenProps } from "../route-screen.tsx";
import { LinkContext, SettingsContext } from "../settings-context.ts";
import { SignoutAction, SignoutContext, useLeave } from "../signout-screens.tsx";

// アカウントの設定。利用者の表示の出所と、つなぐ流れ・今のログインの連携の解除の入口を起動の組み立てから渡す。
// 本番は、今のログインの連携の解除とサインアウトを、起動が渡したサインアウトの部品で行う
export function RouteScreen({ deps, state, frame, io, params, online }: ScreenProps) {
  const [client] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  const entry = useContext(SignoutContext);
  const onDeleted = useLeave();
  const linkLogin = useContext(LinkContext);
  const onSettings = useContext(SettingsContext);
  // つながらないまま始めたときは、起動が利用者を読めていないので、端末の写しから出す
  const unread = state.self.kind === "error" && state.self.reason === SELF_OFFLINE;
  const self: SelfSource = deps.selfFrom === "read" || unread ? { kind: "read" } : { kind: "boot", self: state.self };
  return (
    <>
      <MeScreen
        client={client}
        io={io}
        role={frame.role(null)}
        frame={frame}
        self={self}
        params={params}
        idps={state.idps}
        webPushPublicKey={state.webPushPublicKey}
        linkLogin={linkLogin}
        unlinkCurrent={entry?.unlinkCurrent ?? deps.unlinkCurrent}
        onSettings={onSettings}
        {...(onDeleted === undefined ? {} : { onDeleted })}
        // 本番の 2 つの入口は、途中の状態の保存先を自分で持つ
        ownStorage={entry !== null}
      />
      {entry === null ? null : <SignoutAction entry={entry} online={online} />}
    </>
  );
}
