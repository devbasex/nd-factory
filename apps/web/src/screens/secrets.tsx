import { type ReactNode, type RefObject, useContext, useEffect, useRef, useState } from "react";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { type OpenField, SecretDetail, SecretRow } from "./secret-detail.tsx";
import type { FilledValue } from "./secret-value.tsx";
import { type CreateSecrets, type KeptNew, NewSecret } from "./secret-new.tsx";
import { headingOf, RiskNote, type Secret, type SecretHolder, viewersOf } from "./secret-parts.tsx";
import { LostShares, type Unshare, UnshareDialog, useUnshare } from "./secret-shares.tsx";
import { itemOn } from "./settings/served-items.ts";
import { usePaneFocus } from "./settings/settings-pane.tsx";
import type { GroupScope } from "./shared/account-groups.ts";
import { DifferenceGuide } from "./shared/difference-guide.tsx";
import { SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { useSecretReader } from "./shared/secret-reader.ts";
import { type ReadSpec, rowsOf as itemsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, KeptNote, ListState, rowsOf, WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";

// シークレットの一覧・登録・削除（docs/nd-factory/detail/secrets.md の「フロント」）。登録の欄は secret-new.tsx、行の詳細と 1 つずつの変更は secret-detail.tsx が持つ。設定の「アカウント」「チーム」とプロジェクトの設定が、
// それぞれの置き場を渡して使う。登録済みの値は shared/secret-reader.ts だけが読む。読んだ値も書いた値も、ページの状態にだけ持ち、端末に残さない

type SecretRoute = "R9" | "R14" | "R28";

// 同じ理由のコードを、PC のコンテナの名前の重なりも使う
const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "name_taken" ? "screens.secrets.nameTaken" : reasonKey(reason));

type Send = SettingsAction["run"];
type Go = (send: Send) => void;
// やめた詳細の欄と、その入力
type KeptField = { secretId: string; field: OpenField };

/** 開く欄。secretId があればその値の欄、無ければ登録の欄 */
export type SecretAsk = { readonly secretId: string | null };

type Props<R extends SecretRoute> = {
  client: RouteClient<R>;
  io: ScreenIo;
  frame: FrameState;
  holder: SecretHolder;
  // 登録・変更・削除を出すか。チームとプロジェクトは持ち主だけ
  editable: boolean;
  returnTo: string;
  // 読めた一覧を設定の項目の行へ返す。読めていなければ null
  onList?: (list: readonly Secret[] | null) => void;
  // 項目の行と足りないものの欄が、外から開くよう頼む欄。同じものを 2 度は開かない
  ask?: SecretAsk | null;
  // 頼まれて開いた欄を閉じたか、その欄から登録を送った。頼んだ側が ask を捨てる
  onAskEnd?: () => void;
  // アカウントグループを 2 つ以上持つ人が選んでいるもの。選んだものと「どのグループでも使う」ものだけを並べ、登録はここへ入れる
  group?: GroupScope | undefined;
};

/** 一覧の読み出し・1 つずつの操作・すぐ保存。読めた一覧は親へも返す */
function useSecrets<R extends SecretRoute>({ client, io, holder, returnTo, onList }: Props<R>) {
  const projectId = holder.holder === "project" ? holder.project_id : null;
  const spec: ReadSpec<R, Secret[]> = {
    // どのルートもこの操作を持つが、型の引数のままでは絞れない
    reads: [{ op: "secrets.list" as Parameters<RouteClient<R>["call"]>[0], item: holder, pages: "all" }],
    ...(projectId === null ? {} : { projectId }),
    offline: "unreadable",
    returnTo,
    select: (parts) => itemsOf<Secret>(parts["secrets.list"]),
  };
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo, routeProjectId: projectId, failed: "screens.secrets.failed", reload: read.reload, rejectedKey });
  const online = io.online();
  const { reload } = read;
  // つながらないまま開いたら、つながったときに読む
  const unreadOffline = online && read.kind === "offline";
  useEffect(() => {
    if (unreadOffline) reload();
  }, [unreadOffline, reload]);
  // 開いた後に切れたら、読めている一覧は出したままにする
  const rows = read.kind === "offline" && read.value !== null ? read.value : rowsOf(read);
  const list = Array.isArray(rows) ? rows : null;
  // 一覧は描くたびに作り直されることがあるので、中身が変わったときだけ返す。値は一覧に入っていない
  const listed = JSON.stringify(list);
  useEffect(() => onList?.(list), [listed, onList]);
  const save = useInstantSave<Secret, R>(client, io, {
    returnTo,
    routeProjectId: projectId,
    read,
    stateOf: (id) => list?.find((secret) => secret.secret_id === id),
    versionOf: (secret) => secret.version,
    confirmed: (item) => item as Secret,
    rejectedKey,
  });
  const reader = useSecretReader(client, io, { holder, returnTo, reload });
  return { read, rows, list, action, save, online, reader };
}
type Secrets = ReturnType<typeof useSecrets>;

/** 最後に押した操作。結果が分からないときに、同じ中身を新しく送る。値を含むので、確定するか欄を閉じたら捨てる */
function useLastWrite(action: SettingsAction) {
  const [last, setLast] = useState<{ go: Go } | null>(null);
  const [anew, setAnew] = useState(false);
  return {
    left: last !== null,
    anew,
    setAnew,
    press: (go: Go) => {
      setLast({ go });
      go(action.run);
    },
    forget: () => setLast(null),
    sendAnew: () => last?.go(action.runAnew),
  };
}
type LastWrite = ReturnType<typeof useLastWrite>;

/** 登録の欄。やめた入力と、開き直している入力は、どちらも値を含むので、ページの状態にだけ持つ */
function useNewSecret(holder: SecretHolder, group: GroupScope | undefined, action: SettingsAction, { press, forget }: LastWrite) {
  const [adding, setAdding] = useState(false);
  const [kept, setKept] = useState<KeptNew | null>(null);
  const [restoring, setRestoring] = useState<KeptNew | null>(null);
  // 開き直した回数。登録の欄を開いたまま前の入力に戻るとき、欄を作り直す
  const [restored, setRestored] = useState(0);
  const start = () => {
    setKept(null);
    setRestoring(null);
    setAdding(true);
  };
  const close = () => {
    setAdding(false);
    forget();
    setRestoring(null);
  };
  const restore = () => {
    if (kept === null) return;
    action.setNote(null);
    setRestoring(kept);
    setRestored(restored + 1);
    setKept(null);
    setAdding(true);
  };
  // 1 件ずつ送り、確定したら次を送る。途中で止まったら、残りは欄に残る
  const create: CreateSecrets = ([item, ...rest], onDone) => {
    if (item === undefined) return close();
    const confirmed = () => {
      onDone(item.index);
      create(rest, onDone);
    };
    press((send) => send("secrets.create", { ...item.values, ...(group === undefined ? {} : { account_group: group.selected }) }, { ids: holder }, "screens.secrets.created", confirmed));
  };
  return { adding, kept, setKept, restoring, restored, start, close, restore, create };
}

/** 次に描いたらフォーカスを移す所。lost は、押した所が消えてフォーカスを失ったときだけ移す */
type FocusAt = { at: string; lost: boolean };

function useFocusAt(box: RefObject<HTMLDivElement | null>) {
  const [focusAt, setFocusAt] = useState<FocusAt | null>(null);
  useEffect(() => {
    if (focusAt === null) return;
    setFocusAt(null);
    if (!focusAt.lost || document.activeElement === null || document.activeElement === document.body) box.current?.querySelector<HTMLElement>(focusAt.at)?.focus();
  }, [focusAt, box]);
  return setFocusAt;
}
const FIELD = "[data-save-field] input, [data-save-field] textarea";

/** 詳細を開いている行と、その中で開いている欄。欄は値を含むので、ページの状態にだけ持つ */
function useOpenRow({ list, save, action }: Secrets, setFocusAt: (next: FocusAt) => void) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [field, setField] = useState<OpenField | null>(null);
  const [keptField, setKeptField] = useState<KeptField | null>(null);
  // 書きかけの詳細の欄を閉じ、入力を残す。何も変えていなければ残さない。今の値を入れた欄は、本人の確認を通さずに値をもう一度見る道になるので残さない
  const leaveField = () => {
    if (field === null || openId === null) return;
    const secret = list?.find((one) => one.secret_id === openId);
    const first = { value: "", start_url: "", region: secret?.sso_region ?? "", use: secret?.description ?? "" }[field.part];
    if (field.filled === undefined && field.text !== first && field.text !== "") setKeptField({ secretId: openId, field });
    setField(null);
  };
  const openField = (id: string, next: OpenField) => {
    setField(next);
    // 同じ欄を開いたら、前にやめた入力は要らない。ほかの欄の入力は残す
    setKeptField((now) => (now?.secretId === id && now.field.part === next.part ? null : now));
    setFocusAt({ at: FIELD, lost: false });
  };
  const openRow = (id: string | null, next: OpenField | null = null) => {
    leaveField();
    save.clear();
    action.setNote(null);
    setOpenId(id);
    if (id !== null && next !== null) openField(id, next);
  };
  return {
    openId,
    field,
    setField,
    // 後から開いた別の欄は消さない
    dropFilled: (filled: FilledValue) => setField((now) => (now?.filled === filled ? null : now)),
    keptField,
    openField,
    openRow,
    replace: (secret: Secret) => openRow(secret.secret_id, { part: secret.sso_region === null ? "value" : "start_url", text: "", kind: secret.kind }),
    cancelField: () => {
      leaveField();
      save.clear();
      if (field !== null) setFocusAt({ at: `[data-edit="${field.part}"]`, lost: true });
    },
    savedField: (part: OpenField["part"]) => {
      // 保存の間に閉じたか、ほかの欄を開いていれば、そのままにする
      setField((now) => (now?.part === part ? null : now));
      setFocusAt({ at: `[data-edit="${part}"]`, lost: true });
    },
    // 移した行は一覧から外れる。戻せるよう、「元に戻す」へ移る
    moved: () => setFocusAt({ at: '[data-save-result="group"] button', lost: true }),
    removed: () => {
      setField(null);
      setOpenId(null);
      setFocusAt({ at: '[data-opens="new"]', lost: true });
    },
    // 取りやめた渡し先のボタンは消えるので、行へ移る
    unshared: (id: string) => setFocusAt({ at: `[data-open="${id}"]`, lost: false }),
  };
}
type OpenRow = ReturnType<typeof useOpenRow>;

/** 削除の確認と送信 */
function useRemoval(holder: SecretHolder, { press, forget }: LastWrite, onRemoved: () => void) {
  const [deleting, setDeleting] = useState<Secret | null>(null);
  const remove = () => {
    if (deleting === null) return;
    const { secret_id, version } = deleting;
    setDeleting(null);
    const removed = () => {
      forget();
      onRemoved();
    };
    press((send) => send("secrets.delete", undefined, { ids: { ...holder, secret_id }, check: { version } }, "screens.secrets.deleted", removed));
  };
  return { deleting, setDeleting, remove };
}

type RowsProps = Pick<Props<SecretRoute>, "holder" | "frame" | "editable" | "group"> & { secrets: Secrets; row: OpenRow; onDelete: (secret: Secret) => void; onUnshare: (secret: Secret, unshare: Unshare) => void };

/** 一覧の 1 行と、開いていればその詳細 */
function SecretItem({ read, holder, frame, editable, group, secrets: { save, action, online, reader }, row, onDelete, onUnshare }: RowsProps & { read: Secret }) {
  const id = read.secret_id;
  // 送っている変更を重ねて出す
  const secret = save.shown(id) ?? read;
  const { openId, field, keptField, openRow } = row;
  return (
    <SecretRow {...{ secret, holder, frame, editable, online }} open={openId === id} onToggle={() => openRow(openId === id ? null : id)} onReplace={() => row.replace(secret)}>
      <SecretDetail
        {...{ secret, holder, frame, editable, online, save, reader, field, group }}
        onMoved={row.moved}
        onOpen={(next) => row.openField(id, next)}
        onField={row.setField}
        onDropFilled={row.dropFilled}
        onCancel={row.cancelField}
        kept={keptField?.secretId === id ? { part: keptField.field.part, note: <KeptFieldNote row={row} /> } : null}
        onSaved={row.savedField}
        onDelete={() => onDelete(secret)}
        onUnshare={(unshare) => onUnshare(secret, unshare)}
        deleting={action.busy}
      />
    </SecretRow>
  );
}

// やめた詳細の欄の入力に戻る知らせ
function KeptFieldNote({ row: { keptField, openRow } }: { row: OpenRow }) {
  return keptField === null ? null : <KeptNote onRestore={() => openRow(keptField.secretId, keptField.field)} />;
}

/** 選んでいるアカウントグループの一覧に出すものか。1 つだけの人には、すべて出す */
const isListed = (secret: Secret, group: GroupScope | undefined) => group === undefined || secret.account_group === group.selected || secret.account_group === "any";

// 行の外に出す保存の結果。閉じた後か行が消えた後に保存できなかったと分かったものと、移して一覧から外れたもの
function OutsideSave({ secrets: { list, save, online }, group, openId }: { secrets: Secrets; group: GroupScope | undefined; openId: string | null }) {
  const { t } = useI18n();
  const { note } = save;
  if (note === null) return null;
  const secret = save.shown(note.target) ?? list?.find((one) => one.secret_id === note.target);
  const isShown = secret !== undefined && isListed(secret, group);
  if (isShown ? !note.alert || openId === note.target : !note.alert && secret === undefined) return null;
  return <SaveResult save={save} target={note.target} part={note.part} online={online} name={secret?.name ?? t("settings.secrets.title")} />;
}

// 一覧そのものと、読めないときの文
function SecretRows(props: RowsProps) {
  const { t } = useI18n();
  const { read, rows, list, save } = props.secrets;
  const { group, holder } = props;
  const Heading = headingOf(holder);
  if (list === null && read.kind === "offline") return <p className="nd-note">{t("state.offlineNotCached")}</p>;
  // 送っている変更を重ねて、どちらに並べるかを決める
  const placeOf = (secret: Secret) => (save.shown(secret.secret_id) ?? secret).account_group;
  const own = group === undefined ? list : (list?.filter((secret) => placeOf(secret) === group.selected) ?? null);
  const shared = group === undefined ? [] : (list?.filter((secret) => placeOf(secret) === "any") ?? []);
  const items = (secrets: readonly Secret[] | null) => secrets?.map((secret) => <SecretItem key={secret.secret_id} {...props} read={secret} />);
  return (
    <>
      <ListState rows={Array.isArray(rows) ? [...(own ?? [])] : rows} emptyKey="screens.secrets.empty" unreadKey="screens.secrets.unread">
        {items(own)}
      </ListState>
      {shared.length === 0 ? null : (
        <section data-part="any-group" aria-label={t("screens.accountGroups.any")}>
          <Heading>{t("screens.accountGroups.any")}</Heading>
          <ListState rows={shared} emptyKey="screens.secrets.empty" unreadKey="screens.secrets.unread">
            {items(shared)}
          </ListState>
        </section>
      )}
      {rows === "unread" ? <Button onClick={read.reload}>{t("common.retry")}</Button> : null}
    </>
  );
}

// 登録の欄を開いていないときの中身。notes は操作の結果、keptNew はやめた登録の入力に戻る知らせ
function SecretListBody({ notes, keptNew, onNew, ...rows }: RowsProps & { notes: ReactNode; keptNew: ReactNode; onNew: () => void }) {
  const { t } = useI18n();
  const { editable, secrets, row, holder } = rows;
  const { list, action, online, reader } = secrets;
  return (
    <>
      {notes}
      {keptNew}
      {row.keptField?.secretId === row.openId ? null : <KeptFieldNote row={row} />}
      <OutsideSave secrets={secrets} group={rows.group} openId={row.openId} />
      {editable ? null : <p className="nd-note">{t(reader === null || holder.holder === "user" ? "screens.secrets.detail.member" : "screens.secretValue.viewers.member")}</p>}
      {!online && list !== null ? (
        <p className="nd-note" role="status" data-part="lost">
          {t("screens.secrets.detail.lost")}
        </p>
      ) : null}
      <SecretRows {...rows} />
      {editable && list !== null ? (
        <p>
          <Button needsConnection={!online} disabled={action.busy} data-opens="new" onClick={onNew}>
            {rows.group === undefined ? t("screens.secrets.add") : t("screens.accountGroups.registerIn", { group: rows.group.name })}
          </Button>
        </p>
      ) : null}
    </>
  );
}

/** 頼まれた欄を 1 回だけ開き、閉じたら onEnd で知らせる。部品を作り直した後は、まだ閉じていない欄を開き直す */
function useAsked(ask: SecretAsk | null, onEnd: (() => void) | undefined, { list, shown, show }: { list: readonly Secret[] | null; shown: boolean; show: (secret: Secret | undefined) => void }) {
  const answered = useRef<SecretAsk | null>(null);
  const wasShown = useRef(false);
  useEffect(() => {
    // 値の欄は、一覧を読めてから開く。一覧を読み直しても開き直さない
    if (ask === null || answered.current === ask || (ask.secretId !== null && list === null)) return;
    answered.current = ask;
    show(list?.find((one) => one.secret_id === ask.secretId));
  }, [ask, list]);
  useEffect(() => {
    if (wasShown.current && !shown) onEnd?.();
    wasShown.current = shown;
  }, [shown]);
}

export function SecretList<R extends SecretRoute>(props: Props<R>) {
  const { holder, frame, editable, group, ask = null, onAskEnd } = props;
  const { t } = useI18n();
  const flags = useContext(FeatureFlagsContext);
  // 違いを書く相手の項目。隠れていれば、違いも書かない
  const other = holder.holder === "team" ? "connectors" : "plugins";
  const secrets = useSecrets(props);
  const { list, action, online } = secrets;
  const write = useLastWrite(action);
  const adding = useNewSecret(holder, group, action, write);
  const open = editable && adding.adding;
  const box = usePaneFocus(open ? "new" : null);
  const row = useOpenRow(secrets, useFocusAt(box));
  const { deleting, setDeleting, remove } = useRemoval(holder, write, row.removed);
  const unsharing = useUnshare({
    projectId: holder.holder === "project" ? holder.project_id : null,
    frame,
    isSharingOn: flags.get("secret_shares") === true,
    press: write.press,
    onDone: (secret, { side }) => {
      write.forget();
      if (side === "to") row.removed();
      else row.unshared(secret.secret_id);
    },
  });

  const openNew = () => {
    row.openRow(null);
    adding.start();
  };
  useAsked(ask, onAskEnd, {
    list,
    shown: open || row.field !== null,
    show: (secret) => (secret === undefined ? openNew() : row.replace(secret)),
  });

  const notes = write.left ? <WriteNotes action={action} online={online} onAnew={() => write.setAnew(true)} /> : <ActionNotes action={action} online={online} />;
  const lead = (
    <>
      {itemOn(other, flags) ? <DifferenceGuide at={holder.holder === "team" ? "teamSecrets" : "secrets"} /> : null}
      <p className="nd-note">{t("screens.secrets.nextStart")}</p>
      <RiskNote viewers={open || holder.holder === "user" ? viewersOf(holder) : editable ? "owner" : "member"} />
    </>
  );
  const keptNew = adding.kept === null ? null : <KeptNote onRestore={adding.restore} />;
  return (
    <div ref={box} data-part="secrets" data-save-part="list">
      {/* 登録の欄は、ツールの検索と一覧を先に出し、案内を「登録」の前に置く */}
      {open ? null : lead}
      {open ? (
        <NewSecret
          key={adding.restored}
          {...{ holder, frame, online, notes, lead }}
          groupName={group?.name}
          busy={action.busy}
          onCancel={adding.close}
          restore={adding.restoring}
          kept={keptNew}
          // 同じ名前は、アカウントグループごとに 1 つずつ登録できる
          registered={list?.filter((secret) => group === undefined || secret.account_group === group.selected) ?? []}
          onKeep={adding.setKept}
          onCreate={(items, onDone) => {
            // 送った後にページが保留になって部品を作り直しても、登録できた行を空の登録の欄で隠さない
            onAskEnd?.();
            adding.create(items, onDone);
          }}
          onReplace={(secret) => {
            adding.close();
            row.replace(secret);
          }}
        />
      ) : (
        <SecretListBody {...{ holder, frame, editable, group, secrets, row, notes, keptNew }} onNew={openNew} onDelete={setDeleting} onUnshare={unsharing.ask} />
      )}
      <ConfirmDialog
        reason="lost"
        open={deleting !== null}
        title={t("screens.secrets.deleteTitle", { name: deleting?.name ?? "" })}
        body={t("screens.secrets.deleteBody")}
        confirmLabel={t("screens.secrets.delete")}
        danger
        onConfirm={remove}
        onClose={() => setDeleting(null)}
      >
        <LostShares shared={deleting?.shared} frame={frame} />
      </ConfirmDialog>
      <UnshareDialog unsharing={unsharing} frame={frame} />
      <WriteDialogs action={action} anew={write.anew} onAnew={write.sendAnew} onClose={() => write.setAnew(false)} />
    </div>
  );
}
