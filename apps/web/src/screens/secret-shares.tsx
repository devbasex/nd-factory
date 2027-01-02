import { useState } from "react";
import type { FrameState } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import type { Secret } from "./secret-parts.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { SettingsAction } from "./shared/settings-action.ts";

// 別のプロジェクトへ渡したことの表示と取りやめ（docs/nd-factory/detail/secrets.md の「設定のページで見る・取りやめる」）。
// 見えない渡し先は、API が返す「あること」だけを出し、名前も数も出さない

/** 取りやめる渡し。from は渡し先 1 つ、from_unseen は見えない渡し先のすべて、to は渡し先の側から */
export type Unshare = { side: "from"; to_project_id: string } | { side: "from_unseen" } | { side: "to" };
type Ask = { secret: Secret; unshare: Unshare };

const EFFECTS: Record<Unshare["side"], MessageKey> = {
  from: "screens.secrets.shares.stopBody",
  from_unseen: "screens.secrets.shares.stopUnseenBody",
  to: "screens.secrets.shares.stopReceivedBody",
};

// 渡し先が返らないときの文。API は見えない渡し先があることを持ち主にだけ返すので、「だけ」と言えるのは持ち主にだけである
const unsharedKey = (owner: boolean): MessageKey => (owner ? "screens.secrets.detail.thisProject" : "screens.secrets.detail.thisProjectMember");

/** 一覧の行に出す、プロジェクトの置き場のシークレットがどこで使えるかの文 */
export function useSharedText(secret: Secret, frame: FrameState, owner: boolean): string {
  const { t } = useI18n();
  if (secret.received === true) return t("screens.secrets.shares.received");
  const { project_ids: ids = [], has_unseen: hasUnseen = false } = secret.shared ?? {};
  const texts = [...(ids.length === 0 ? [] : [t("screens.secrets.shares.to", { names: ids.map((id) => projectNameOf(frame, id)).join("・") })]), ...(hasUnseen ? [t("screens.secrets.shares.outside")] : [])];
  return texts.length === 0 ? t(unsharedKey(owner)) : texts.join("・");
}

type SharesProps = { secret: Secret; frame: FrameState; owner: boolean; disabled: boolean; online: boolean; onUnshare: (unshare: Unshare) => void };

/** 詳細の「渡すプロジェクト」の、プロジェクトの置き場の中身。取りやめるボタンは持ち主にだけ出す */
export function SecretShares({ secret, frame, owner, disabled, online, onUnshare }: SharesProps) {
  const { t } = useI18n();
  const { project_ids: ids = [], has_unseen: hasUnseen = false } = secret.shared ?? {};
  const stop = (unshare: Unshare, label: MessageKey, name?: string) =>
    owner ? (
      <Button needsConnection={!online} disabled={disabled} onClick={() => onUnshare(unshare)} {...(name === undefined ? {} : { "aria-label": t("screens.secrets.shares.stopOf", { name }) })}>
        {t(label)}
      </Button>
    ) : null;
  if (secret.received === true) {
    return (
      <>
        <p>{t("screens.secrets.shares.received")}</p>
        <p className="nd-note">{t("screens.secrets.shares.receivedNote")}</p>
        {stop({ side: "to" }, "screens.secrets.shares.stop")}
      </>
    );
  }
  if (ids.length === 0 && !hasUnseen) return <p>{t(unsharedKey(owner))}</p>;
  return (
    <>
      {ids.length === 0 ? null : (
        <>
          <p>{t("screens.secrets.shares.lead")}</p>
          <ul data-part="shared-to">
            {ids.map((id) => (
              <li key={id}>
                {projectNameOf(frame, id)} {stop({ side: "from", to_project_id: id }, "screens.secrets.shares.stop", projectNameOf(frame, id))}
              </li>
            ))}
          </ul>
        </>
      )}
      {hasUnseen ? (
        <div data-part="shared-unseen">
          <p>{t("screens.secrets.shares.outside")}</p>
          {stop({ side: "from_unseen" }, "screens.secrets.shares.stopUnseen")}
        </div>
      ) : null}
      {owner ? <p className="nd-note">{t("screens.secrets.shares.stopEffect")}</p> : null}
    </>
  );
}

/** 元が無くなると使えなくなる渡し先。削除・移し・永久のアーカイブの確認に出す。無ければ何も出さない */
export function LostShares({ shared, frame }: { shared: Secret["shared"]; frame: FrameState }) {
  const { t } = useI18n();
  if (shared === undefined) return null;
  const { project_ids: ids, has_unseen: hasUnseen } = shared;
  return (
    <div data-part="lost-shares">
      {ids.length === 0 ? null : <p>{t("screens.secrets.shares.lost", { names: ids.map((id) => projectNameOf(frame, id)).join("・") })}</p>}
      {hasUnseen === true ? <p>{t("screens.secrets.shares.lostOutside")}</p> : null}
    </div>
  );
}

// 押した人が、1 人で渡し直せるか。渡せるのは両方のチームの持ち主だけで、トグルが Off の間は誰も渡せない
function canShareAgain(frame: FrameState, projectIds: readonly string[], isSharingOn: boolean): boolean {
  const owns = (id: string) => frame.teams?.some((team) => team.team_id === frame.projectTeams?.get(id) && team.my_role === "owner") === true;
  return isSharingOn && projectIds.every(owns);
}

type UnshareOptions = {
  projectId: string | null;
  frame: FrameState;
  isSharingOn: boolean;
  press: (go: (send: SettingsAction["run"]) => void) => void;
  onDone: (secret: Secret, unshare: Unshare) => void;
};

/** 取りやめの送信と、その場で元に戻せないときだけの確認 */
export function useUnshare({ projectId, frame, isSharingOn, press, onDone }: UnshareOptions) {
  const [asking, setAsking] = useState<Ask | null>(null);
  const send = ({ secret, unshare }: Ask) => {
    setAsking(null);
    if (projectId === null) return;
    press((run) => run("secret_shares.delete", undefined, { ids: { ...unshare, project_id: projectId, secret_id: secret.secret_id } }, "screens.secrets.shares.stopped", () => onDone(secret, unshare)));
  };
  const ask = (secret: Secret, unshare: Unshare) => {
    const next = { secret, unshare };
    if (projectId !== null && unshare.side === "from" && canShareAgain(frame, [projectId, unshare.to_project_id], isSharingOn)) send(next);
    else setAsking(next);
  };
  return { asking, ask, confirm: () => asking !== null && send(asking), close: () => setAsking(null) };
}

export function UnshareDialog({ unsharing: { asking, confirm, close }, frame }: { unsharing: ReturnType<typeof useUnshare>; frame: FrameState }) {
  const { t } = useI18n();
  const unshare = asking?.unshare;
  return (
    <ConfirmDialog
      reason="needs_others"
      open={asking !== null}
      title={t("screens.secrets.shares.stopTitle", { name: asking?.secret.name ?? "" })}
      body={unshare === undefined ? "" : t(EFFECTS[unshare.side], unshare.side === "from" ? { project: projectNameOf(frame, unshare.to_project_id) } : {})}
      confirmLabel={t("screens.secrets.shares.stop")}
      danger
      onConfirm={confirm}
      onClose={close}
    />
  );
}
