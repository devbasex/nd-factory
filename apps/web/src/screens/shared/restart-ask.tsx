import { RESTART_ASK_SOURCE } from "@nd-factory/contracts/ndf-run";
import type { ReactNode } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import type { Approval } from "./approval-material.tsx";
import type { Decision } from "./decision.tsx";
import { type SettingsAction, useSettingsAction } from "./settings-action.ts";
import { ActionNotes, AskDialog } from "./settings-parts.tsx";
import { AnswerProject } from "./shown-project.tsx";

// 会話から頼まれた再起動の確かめ（docs/nd-factory/detail/session-restarts.md の「会話から頼む」）。
// 会話は `ndf ask` で再起動の区分の質問を出すだけで、持ち主が「再起動」を押したときに、フロントが持ち主のログインで再起動を送る。
// 送れたら、質問に回答して会話へ知らせる。押すまで、セッションは止まらない

type Place = NonNullable<Approval["place"]>;

/** 再起動を送る口。再起動を送れるページだけが作る */
export type RestartAsk = { action: SettingsAction; start(place: Place, onStarted: () => void): void };

export function useRestartAsk<R extends RouteId>(client: RouteClient<R>, io: ScreenIo, returnTo: string): RestartAsk {
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed" });
  return {
    action,
    start: (place, onStarted) => action.run("session_containers.restart", {}, { ids: { machine_id: place.machine_id, session_id: place.container_id } }, "local.control.restartSent", onStarted),
  };
}

/**
 * 会話が自分のセッションの再起動を頼んだ質問か。頼んだセッションは、質問を出したセッション（`place`）に限る。
 * 利用者が作った開発コンテナ（ID が `ses_` で始まらないもの）は再起動できないので、ほかの質問と同じに答える
 */
export const isRestartAsk = (approval: Approval): boolean =>
  approval.gate === "ask" && approval.material?.ask?.source === RESTART_ASK_SOURCE && approval.place !== null && approval.place.container_id.startsWith("ses_");

/** 再起動の確かめの答えの欄。「再起動」は再起動を送れてから、「再起動しない」はすぐ、決まった文で質問に回答する */
export function RestartAnswers({ approval, decision, restart, io, extra }: { approval: Approval; decision: Decision; restart: RestartAsk; io: ScreenIo; extra?: ReactNode }) {
  const { t } = useI18n();
  const place = approval.place;
  if (place === null) return null;
  const check = { version: approval.version, material_digest: approval.material_digest };
  const reply = (key: MessageKey): void => decision.submit({ answer: "reply", reason: t(key) }, check, [{ name: t("local.ask.note"), value: t(key) }]);
  const locked = decision.locked || restart.action.busy;
  return (
    <div className="nd-answers" data-answers="" data-restart-ask="">
      <p className="nd-note">{t("local.ask.restartNote")}</p>
      <div className="nd-answer-bar">
        <AnswerProject />
        {extra}
        <Button variant="primary" data-control="restart" needsConnection={!io.online()} disabled={locked} onClick={() => restart.start(place, () => reply("local.ask.restartAccepted"))}>
          {t("local.control.restart")}
        </Button>
        <Button disabled={locked} onClick={() => reply("local.ask.restartDeclined")}>
          {t("local.ask.restartDecline")}
        </Button>
      </div>
      <ActionNotes action={restart.action} online={io.online()} />
      <AskDialog action={restart.action} />
    </div>
  );
}
