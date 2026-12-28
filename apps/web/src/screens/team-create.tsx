import { useState } from "react";
import { generatePath, useLocation, useNavigate } from "react-router";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { TextField } from "../ui/text-field.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog, errorsOf } from "./shared/settings-parts.tsx";

// チームを作る部品。枠・最初のページ・設定の「アカウント」が使うので、分けて読み込む設定の「チーム」（team.tsx）と別に置く

const teamPath = (teamId: string) => generatePath(routePath("R9"), { teamId });

export type CreateTeamProps = {
  action: SettingsAction;
  online: boolean;
  // 名前の初期値。設定は空、R2 は利用者の言語の初期値（翻訳のキー screens.team.defaults.name）を渡す
  defaultName: string;
  // 描いた時点でダイアログを開くか。R2 が、席を持つチームが 0 件のときに渡す（#4 の決定 10）
  openAtFirst?: boolean;
  // 作った後に移る先を変える。セットアップ（R18）は、作ったチームの R9 へ移らずに次のステップを出す
  onCreated?: (teamId: string) => void;
  // ダイアログを開かず、名前の欄と「作成」をその場に出す。セットアップ（R18）が使う
  inline?: boolean;
};

// チームを作るダイアログ。作った人は持ち主になる。作ったら作ったチームの R9 へ移る（枠の一覧は書いた後の読み直しの表が読み直す）。
// 設定の「アカウント」の所属チームと、席を持つチームが 0 件のときの R2 が使う
export function CreateTeam({ action, online, defaultName, openAtFirst = false, onCreated, inline = false }: CreateTeamProps) {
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
      if (typeof item["team_id"] !== "string") return;
      if (onCreated === undefined) void navigate(teamPath(item["team_id"]));
      else onCreated(item["team_id"]);
    });
  };
  const field = <TextField label={t("fields.teams_create.name.label")} value={name} onChange={setName} errorKey={errors["name"]} />;
  if (inline) {
    return (
      <section aria-label={t("screens.team.sections.create")} data-section="create">
        {field}
        <p>
          <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={create}>
            {t("screens.team.actions.create")}
          </Button>
        </p>
      </section>
    );
  }
  return (
    <section aria-label={t("screens.team.sections.create")} data-section="create">
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={() => setOpen(true)}>
          {t("screens.team.actions.createTeam")}
        </Button>
      </p>
      <FormDialog
        open={open}
        title={t("screens.team.create.title")}
        body={t("screens.team.create.body")}
        confirmLabel={t("screens.team.actions.create")}
        onConfirm={create}
        onClose={() => setOpen(false)}
      >
        {field}
      </FormDialog>
    </section>
  );
}

// ヘッダーのチームの切り替えの末尾に出す「チームを作る」。結果の知らせも同じ面の中に出す
export function CreateTeamEntry({ client, io, online }: { client: RouteClient<"R9">; io: ScreenIo; online: boolean }) {
  const { pathname, search } = useLocation();
  const action = useSettingsAction(client, io, { returnTo: `${pathname}${search}`, failed: "screens.team.states.failed" });
  return (
    <>
      <ActionNotes action={action} online={online} />
      <CreateTeam action={action} online={online} defaultName="" />
      <AskDialog action={action} />
    </>
  );
}
