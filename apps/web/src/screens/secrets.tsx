import { useEffect, useState } from "react";
import type { FrameState, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { type OpenField, SecretDetail, SecretRow } from "./secret-detail.tsx";
import { type CreateSecrets, type KeptNew, NewSecret } from "./secret-new.tsx";
import type { Secret, SecretHolder } from "./secret-parts.tsx";
import { usePaneFocus } from "./settings/settings-pane.tsx";
import { SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { type ReadSpec, rowsOf as itemsOf, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, KeptNote, ListState, rowsOf, WriteDialogs, WriteNotes } from "./shared/settings-parts.tsx";

// シークレットの一覧・登録・削除（docs/nd-factory/detail/secrets.md の「フロント」）。登録の欄は secret-new.tsx、行の詳細と 1 つずつの変更は secret-detail.tsx が持つ。設定の「アカウント」「チーム」とプロジェクトの設定が、
// それぞれの置き場を渡して使う。値は書くだけで、読む操作が無い。書いた値は欄の状態にだけ持ち、端末に残さない

type SecretRoute = "R9" | "R14" | "R28";

// 同じ理由のコードを、PC のコンテナの名前の重なりも使う
const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "name_taken" ? "screens.secrets.nameTaken" : reasonKey(reason));

type Send = SettingsAction["run"];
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
};

export function SecretList<R extends SecretRoute>({ client, io, frame, holder, editable, returnTo, onList, ask = null }: Props<R>) {
  const { t } = useI18n();
  const spec: ReadSpec<R, Secret[]> = {
    // どのルートもこの操作を持つが、型の引数のままでは絞れない
    reads: [{ op: "secrets.list" as Parameters<RouteClient<R>["call"]>[0], item: holder, pages: "all" }],
    ...(holder.holder === "project" ? { projectId: holder.project_id } : {}),
    offline: "unreadable",
    returnTo,
    select: (parts) => itemsOf<Secret>(parts["secrets.list"]),
  };
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, {
    returnTo,
    routeProjectId: holder.holder === "project" ? holder.project_id : null,
    failed: "screens.secrets.failed",
    reload: read.reload,
    rejectedKey,
  });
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
    routeProjectId: holder.holder === "project" ? holder.project_id : null,
    read,
    stateOf: (id) => list?.find((secret) => secret.secret_id === id),
    versionOf: (secret) => secret.version,
    confirmed: (item) => item as Secret,
    rejectedKey,
  });

  // 登録の欄を開いているか
  const [adding, setAdding] = useState(false);
  // 詳細を開いている行と、その中で開いている欄。欄は値を含むので、ページの状態にだけ持つ
  const [openId, setOpenId] = useState<string | null>(null);
  const [field, setField] = useState<OpenField | null>(null);
  const [deleting, setDeleting] = useState<Secret | null>(null);
  const [anew, setAnew] = useState(false);
  // 最後に押した操作。結果が分からないときに、同じ中身を新しく送る。値を含むので、確定するか欄を閉じたら捨てる
  const [last, setLast] = useState<{ go: (send: Send) => void } | null>(null);
  // やめた入力と、開き直している入力。どちらも値を含むので、ページの状態にだけ持つ
  const [kept, setKept] = useState<KeptNew | null>(null);
  const [restoring, setRestoring] = useState<KeptNew | null>(null);
  // 開き直した回数。登録の欄を開いたまま前の入力に戻るとき、欄を作り直す
  const [restored, setRestored] = useState(0);
  const [keptField, setKeptField] = useState<KeptField | null>(null);
  const open = editable && adding;
  const box = usePaneFocus(open ? "new" : null);
  // 次に描いたらフォーカスを移す所。lost は、押した所が消えてフォーカスを失ったときだけ移す
  const [focusAt, setFocusAt] = useState<{ at: string; lost: boolean } | null>(null);
  useEffect(() => {
    if (focusAt === null) return;
    setFocusAt(null);
    if (!focusAt.lost || document.activeElement === null || document.activeElement === document.body) box.current?.querySelector<HTMLElement>(focusAt.at)?.focus();
  }, [focusAt, box]);
  const FIELD = "[data-save-field] input, [data-save-field] textarea";

  // 書きかけの詳細の欄を閉じ、入力を残す。何も変えていなければ残さない
  const leaveField = () => {
    if (field === null || openId === null) return;
    const secret = list?.find((one) => one.secret_id === openId);
    const first = { value: "", start_url: "", region: secret?.sso_region ?? "", use: secret?.description ?? "" }[field.part];
    if (field.text !== first && field.text !== "") setKeptField({ secretId: openId, field });
    setField(null);
  };
  const close = () => {
    setAdding(false);
    setLast(null);
    setRestoring(null);
  };
  const openNew = () => {
    leaveField();
    setOpenId(null);
    save.clear();
    action.setNote(null);
    setKept(null);
    setRestoring(null);
    setAdding(true);
  };
  const openRow = (id: string | null, next: OpenField | null = null) => {
    leaveField();
    save.clear();
    action.setNote(null);
    setOpenId(id);
    if (id !== null && next !== null) openField(id, next);
  };
  const openField = (id: string, next: OpenField) => {
    setField(next);
    // 同じ欄を開いたら、前にやめた入力は要らない。ほかの欄の入力は残す
    setKeptField((now) => (now?.secretId === id && now.field.part === next.part ? null : now));
    setFocusAt({ at: FIELD, lost: false });
  };
  const replace = (secret: Secret) => openRow(secret.secret_id, { part: secret.sso_region === null ? "value" : "start_url", text: "", kind: secret.kind });
  useEffect(() => {
    if (ask === null) return;
    const secret = list?.find((one) => one.secret_id === ask.secretId);
    if (secret === undefined) openNew();
    else replace(secret);
    // 頼まれたときの 1 回だけ開く。一覧を読み直しても開き直さない
  }, [ask]);
  const restore = () => {
    if (kept === null) return;
    action.setNote(null);
    setRestoring(kept);
    setRestored(restored + 1);
    setKept(null);
    setAdding(true);
  };
  const press = (go: (send: Send) => void) => {
    setLast({ go });
    go(action.run);
  };
  const remove = () => {
    if (deleting === null) return;
    const { secret_id, version } = deleting;
    setDeleting(null);
    const removed = () => {
      setLast(null);
      setField(null);
      setOpenId(null);
      setFocusAt({ at: '[data-opens="new"]', lost: true });
    };
    press((send) => send("secrets.delete", undefined, { ids: { ...holder, secret_id }, check: { version } }, "screens.secrets.deleted", removed));
  };
  // 1 件ずつ送り、確定したら次を送る。途中で止まったら、残りは欄に残る
  const create: CreateSecrets = ([item, ...rest], onDone) => {
    if (item === undefined) return close();
    const confirmed = () => {
      onDone(item.index);
      create(rest, onDone);
    };
    press((send) => send("secrets.create", item.values, { ids: holder }, "screens.secrets.created", confirmed));
  };

  const notes = last === null ? <ActionNotes action={action} online={online} /> : <WriteNotes action={action} online={online} onAnew={() => setAnew(true)} />;
  const lead = (
    <>
      <p className="nd-note">{t("screens.secrets.nextStart")}</p>
      <p className="nd-note">{t("screens.secrets.risk")}</p>
    </>
  );
  const keptNew = kept === null ? null : <KeptNote onRestore={restore} />;
  const keptNote = keptField === null ? null : <KeptNote onRestore={() => openRow(keptField.secretId, keptField.field)} />;
  const rowOf = (read: Secret) => {
    const id = read.secret_id;
    // 送っている変更を重ねて出す
    const secret = save.shown(id) ?? read;
    return (
      <SecretRow key={id} {...{ secret, holder, frame, editable, online }} open={openId === id} onToggle={() => openRow(openId === id ? null : id)} onReplace={() => replace(secret)}>
        <SecretDetail
          {...{ secret, holder, frame, editable, online, save, field }}
          onOpen={(next) => openField(id, next)}
          onField={setField}
          onCancel={() => {
            leaveField();
            save.clear();
            if (field !== null) setFocusAt({ at: `[data-edit="${field.part}"]`, lost: true });
          }}
          kept={keptField?.secretId === id ? { part: keptField.field.part, note: keptNote } : null}
          onSaved={(part) => {
            // 保存の間に閉じたか、ほかの欄を開いていれば、そのままにする
            setField((now) => (now?.part === part ? null : now));
            setFocusAt({ at: `[data-edit="${part}"]`, lost: true });
          }}
          onDelete={() => setDeleting(secret)}
          deleting={action.busy}
        />
      </SecretRow>
    );
  };
  // 閉じた後か、行が消えた後に、保存できなかったと分かったもの
  const failed = save.note?.alert === true && (openId !== save.note.target || list?.every((secret) => secret.secret_id !== openId) === true) ? save.note : null;
  let body;
  if (open) {
    body = (
      <NewSecret
        key={restored}
        {...{ holder, frame, online, notes, lead }}
        busy={action.busy}
        onCancel={close}
        restore={restoring}
        kept={keptNew}
        registered={list ?? []}
        onKeep={setKept}
        onCreate={create}
        onReplace={(secret) => {
          close();
          replace(secret);
        }}
      />
    );
  } else {
    body = (
      <>
        {notes}
        {keptNew}
        {keptField === null || keptField.secretId === openId ? null : keptNote}
        {failed === null ? null : <SaveResult save={save} target={failed.target} part={failed.part} online={online} name={list?.find((secret) => secret.secret_id === failed.target)?.name ?? t("settings.secrets.title")} />}
        {editable ? null : <p className="nd-note">{t("screens.secrets.detail.member")}</p>}
        {!online && list !== null ? (
          <p className="nd-note" role="status" data-part="lost">
            {t("screens.secrets.detail.lost")}
          </p>
        ) : null}
        {list === null && read.kind === "offline" ? (
          <p className="nd-note">{t("state.offlineNotCached")}</p>
        ) : (
          <ListState rows={rows} emptyKey="screens.secrets.empty" unreadKey="screens.secrets.unread">
            {list?.map(rowOf)}
          </ListState>
        )}
        {rows === "unread" && read.kind !== "offline" ? <Button onClick={read.reload}>{t("common.retry")}</Button> : null}
        {editable && list !== null ? (
          <p>
            <Button needsConnection={!online} disabled={action.busy} data-opens="new" onClick={openNew}>
              {t("screens.secrets.add")}
            </Button>
          </p>
        ) : null}
      </>
    );
  }

  return (
    <div ref={box} data-part="secrets">
      {/* 登録の欄は、ツールの検索と一覧を先に出し、案内を「登録」の前に置く */}
      {open ? null : lead}
      {body}
      <ConfirmDialog
        reason="lost"
        open={deleting !== null}
        title={t("screens.secrets.deleteTitle", { name: deleting?.name ?? "" })}
        body={t("screens.secrets.deleteBody")}
        confirmLabel={t("screens.secrets.delete")}
        danger
        onConfirm={remove}
        onClose={() => setDeleting(null)}
      />
      <WriteDialogs action={action} anew={anew} onAnew={() => last?.go(action.runAnew)} onClose={() => setAnew(false)} />
    </div>
  );
}
