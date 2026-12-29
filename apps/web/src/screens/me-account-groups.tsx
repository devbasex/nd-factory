import { ACCOUNT_GROUP_NAME_MAX, type AccountGroupRef, accountGroupRef, FIRST_ACCOUNT_GROUP } from "@nd-factory/contracts/rows/account-groups";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { returnedGroup } from "../app/connector-flow.ts";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { TextField } from "../ui/text-field.tsx";
import { type AccountGroup, type GroupScope, groupsSpec, placesOf } from "./shared/account-groups.ts";
import { useScreenRead, valueOf } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// 「プラグインとシークレット」の、アカウントグループを足す・選ぶ・名前を変える・消す所（docs/nd-factory/work-teams.md の「「プラグインとシークレット」のページ」）。
// 1 つだけの人には、下に「アカウントグループを追加」だけを出す。フィーチャートグル account_groups が Off の間は、読みも出しもしない

type Client = RouteClient<"R14">;
type Opened = "add" | "rename";

const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "name_taken" ? "screens.accountGroups.sameSecret" : reasonKey(reason));

/** 読めた一覧を返す。トグルが On の間だけ描く。読めなければ、読み直しを出す */
function GroupsReader({ client, io, returnTo, onRead }: { client: Client; io: ScreenIo; returnTo: string; onRead: (groups: readonly AccountGroup[]) => void }) {
  const read = useScreenRead(useMemo(() => groupsSpec(returnTo), [returnTo]), client, io);
  const { reload } = read;
  const groups = valueOf(read);
  const listed = JSON.stringify(groups);
  // 中身が変わったときだけ返す
  useEffect(() => {
    if (groups !== null) onRead(groups);
  }, [listed, onRead]);
  // つながらないまま開いたら、つながったときに読む
  const isUnreadOffline = io.online() && read.kind === "offline";
  useEffect(() => {
    if (isUnreadOffline) reload();
  }, [isUnreadOffline, reload]);
  return read.kind === "error" ? <ErrorNotice code={read.reason ?? "unavailable"} onRetry={reload} /> : null;
}

/** children には、選んでいるものを渡す。1 つだけの人とトグルが Off の間は undefined */
export function AccountGroups({ client, io, returnTo, children }: { client: Client; io: ScreenIo; returnTo: string; children: (scope: GroupScope | undefined) => ReactNode }) {
  const { t } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get("account_groups") === true;
  const [listed, setListed] = useState<readonly AccountGroup[]>([]);
  // コネクタの相手の許可のページから戻ったときは、つなぎ始めたときに選んでいたものから始める
  const [selected, setSelected] = useState<AccountGroupRef>(() => returnedGroup(window.sessionStorage) ?? FIRST_ACCOUNT_GROUP);
  const [opened, setOpened] = useState<Opened | null>(null);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.accountGroups.failed", rejectedKey });
  const online = io.online();
  // プラグインを追加するページの間は、選ぶ所を出さない
  const isElsewhere = useSearchParams()[0].get("add") === "1";
  const groups = isOn ? listed : [];
  // 選んでいたものがほかの端末で消えたら、初めのものに戻る
  const now = groups.find(({ account_group }) => account_group === selected) ?? groups[0];
  const isMany = groups.length > 1;

  const bar = useRef<HTMLDivElement>(null);
  const alone = useRef<HTMLParagraphElement>(null);
  // 足した後と消した後は、押したボタンが別の所へ移るので、次に使う所へフォーカスを移す
  const [isMoved, setIsMoved] = useState(false);
  useEffect(() => {
    if (!isMoved) return;
    setIsMoved(false);
    (bar.current?.querySelector("select") ?? alone.current?.querySelector("button"))?.focus();
  }, [isMoved]);

  const open = (next: Opened) => {
    action.setNote(null);
    setOpened(next);
  };
  const add = (name: string) =>
    action.run("account_groups.create", { name }, { ids: {} }, { key: "screens.accountGroups.added", params: { name, first: groups[0]?.name ?? "" } }, (item) => {
      const account_group = accountGroupRef.parse(item["account_group"]);
      setListed([...groups, { account_group, name }]);
      setSelected(account_group);
      setOpened(null);
      setIsMoved(true);
    });
  const rename = ({ account_group }: AccountGroup, name: string) =>
    action.run("account_groups.update", { name }, { ids: { account_group } }, "screens.accountGroups.renamed", () => {
      setListed(groups.map((group) => (group.account_group === account_group ? { ...group, name } : group)));
      setOpened(null);
    });
  // 中身のあるものはサーバーが断る。空のものは足し直せるので、確かめずに消す
  const remove = ({ account_group, name }: AccountGroup) =>
    action.run("account_groups.delete", undefined, { ids: { account_group } }, { key: "screens.accountGroups.removed", params: { name } }, () => {
      setListed(groups.filter((group) => group.account_group !== account_group));
      setSelected(FIRST_ACCOUNT_GROUP);
      setIsMoved(true);
    });

  const button = (label: MessageKey, onClick: () => void) => (
    <Button needsConnection={!online} disabled={action.busy} onClick={onClick}>
      {t(label)}
    </Button>
  );
  const adding = button("screens.accountGroups.add", () => open("add"));
  return (
    <>
      {isOn ? <GroupsReader {...{ client, io, returnTo }} onRead={setListed} /> : null}
      {isMany && now !== undefined && !isElsewhere ? (
        <div ref={bar} className="nd-account-groups" data-part="account-groups">
          <SelectField
            label={t("screens.accountGroups.select")}
            value={now.account_group}
            options={groups.map(({ account_group, name }) => ({ value: account_group, label: name }))}
            onChange={(value) => {
              action.setNote(null);
              setSelected(value as AccountGroupRef);
            }}
          />
          {button("screens.accountGroups.rename", () => open("rename"))}
          {now.account_group === FIRST_ACCOUNT_GROUP ? null : button("screens.accountGroups.remove", () => remove(now))}
          {adding}
        </div>
      ) : null}
      {opened === null ? <ActionNotes action={action} online={online} part="account-groups-note" /> : null}
      <AskDialog action={action} />
      {children(isMany && now !== undefined ? { selected: now.account_group, name: now.name, places: placesOf(groups, t) } : undefined)}
      {groups.length === 1 && !isElsewhere ? (
        <p ref={alone} data-part="add-account-group">
          {adding}
        </p>
      ) : null}
      {opened === null || now === undefined ? null : (
        <NameDialog key={opened} opened={opened} saved={opened === "add" ? "" : now.name} {...{ action, online }} onSave={(name) => (opened === "add" ? add(name) : rename(now, name))} onClose={() => setOpened(null)} />
      )}
    </>
  );
}

/** 名前の欄のダイアログ。確定するまで閉じず、断られた理由を中に出す */
function NameDialog({ opened, saved, action, online, onSave, onClose }: { opened: Opened; saved: string; action: SettingsAction; online: boolean; onSave: (name: string) => void; onClose: () => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(saved);
  const isAdding = opened === "add";
  const typed = name.trim();
  const isBlocked = action.busy || !online || typed === "" || typed === saved;
  const save = () => {
    if (!isBlocked) onSave(typed);
  };
  return (
    <FormDialog
      open
      title={t(isAdding ? "screens.accountGroups.add" : "screens.accountGroups.rename")}
      {...(isAdding ? { body: t("screens.accountGroups.addBody") } : {})}
      confirmLabel={t(isAdding ? "screens.accountGroups.addConfirm" : "screens.secrets.save")}
      confirmDisabled={isBlocked}
      onConfirm={save}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <TextField label={t("screens.accountGroups.name")} value={name} onChange={setName} saved={saved} maxLength={ACCOUNT_GROUP_NAME_MAX} />
      </form>
      <ActionNotes action={action} online={online} />
    </FormDialog>
  );
}
