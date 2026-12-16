import { useState } from "react";
import { generatePath, useLocation, useNavigate } from "react-router";
import type { FrameState, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { TextField } from "../ui/text-field.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog, errorsOf } from "./shared/settings-parts.tsx";

// チームを作る部品。枠・最初の画面・設定の「アカウント」が使うので、分けて読み込む設定の「チーム」（team.tsx）と別に置く

const teamPath = (teamId: string) => generatePath(routePath("R9"), { teamId });

export type CreateTeamProps = {
  frame: FrameState;
  action: SettingsAction;
  online: boolean;
  // 名前の初期値。設定は空、R2 は利用者の言語の初期値（翻訳のキー screens.team.defaults.name）を渡す
  defaultName: string;
  // 描いた時点でダイアログを開くか。R2 が、席を持つチームが 0 件のときに渡す（#4 の決定 10）
  openAtFirst?: boolean;
  // 作った後に移る先を変える。セットアップ（R18）は、作ったチームの R9 へ移らずに次のステップを出す
  onCreated?: (teamId: string) => void;
};

// チームを作るダイアログ。作った人は持ち主になる。作ったら枠の一覧を読み直し、作ったチームの R9 へ移る。
// 設定の「アカウント」の所属チームと、席を持つチームが 0 件のときの R2 が使う
export function CreateTeam({ frame, action, online, defaultName, openAtFirst = false, onCreated }: CreateTeamProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [open, setOpen] = useState(openAtFirst);
  const [name, setName] = useState(defaultName);
  const [errors, setErrors] = useState<FieldErrors>({});
  const create = () => {
    const checked = errorsOf("teams.create", { name });
    setErrors(checked.errors ?? {});
    if (checked.errors !== null) return;
    setOpen(false);
    action.run("teams.create", checked.values, { ids: {} }, "screens.team.states.created", (item) => {
      setName(defaultName);
      frame.reloadPlaces?.();
      if (typeof item["team_id"] !== "string") return;
      if (onCreated === undefined) void navigate(teamPath(item["team_id"]));
      else onCreated(item["team_id"]);
    });
  };
  return (
    <section aria-label={t("screens.team.sections.create")} data-section="create">
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={() => setOpen(true)}>
          {t("screens.team.actions.createTeam")}
        </Button>
      </p>
      <ConfirmDialog
        open={open}
        title={t("screens.team.create.title")}
        body={t("screens.team.create.body")}
        confirmLabel={t("screens.team.actions.create")}
        onConfirm={create}
        onClose={() => setOpen(false)}
      >
        <TextField label={t("fields.teams_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />
      </ConfirmDialog>
    </section>
  );
}

// ヘッダーのチームの切り替えの末尾に出す「チームを作る」。結果の知らせも同じ面の中に出す
export function CreateTeamEntry({ client, io, frame, online }: { client: RouteClient<"R9">; io: ScreenIo; frame: FrameState; online: boolean }) {
  const { pathname, search } = useLocation();
  const action = useSettingsAction(client, io, { returnTo: `${pathname}${search}`, failed: "screens.team.states.failed", reload: () => {} });
  return (
    <>
      <ActionNotes action={action} online={online} />
      <CreateTeam frame={frame} action={action} online={online} defaultName="" />
      <AskDialog action={action} />
    </>
  );
}
