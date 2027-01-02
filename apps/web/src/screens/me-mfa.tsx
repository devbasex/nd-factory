import { useContext, useEffect, useState } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { isStepUpReason, type MfaMethod, type MfaSummary, MfaTasksContext, StepUpContext } from "../app/step-up.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { MFA_PATH, sendMfa } from "./shared/mfa-send.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";
import { ReadList } from "./shared/settings-parts.tsx";

// R14 の「多要素認証」（docs/nd-factory/mfa.md の「フロント」）。方法の一覧・追加・名前の変更・削除と、控えのコードの残り。
// 追加と作り直しは、本人の確認と同じダイアログが行う。フィーチャートグル mfa が Off の間は、設定の枠が項目ごと出さない

/** 控えのコードの残りがこの数以下なら、作り直しを促す */
const FEW_CODES = 3;
const NAME_MAX = 64;

const SPEC: ReadSpec<"R14", MfaSummary[]> = {
  reads: [{ op: "mfa_methods.list", item: {} }],
  // 確認済みの期限を含むので、写しを端末に置かない
  offline: "unreadable",
  returnTo: MFA_PATH,
  select: (parts) => rowsOf<MfaSummary>(parts["mfa_methods.list"]),
};

type Note = { readonly key: MessageKey; readonly params?: Readonly<Record<string, string>>; readonly isAlert?: boolean };
type Ports = { readonly client: RouteClient<"R14">; readonly io: ScreenIo };

export function MfaSettings({ client, io, onMethods }: Ports & { readonly onMethods: (methods: readonly MfaMethod[] | null) => void }) {
  const { t } = useI18n();
  const read = useScreenRead(SPEC, client, io);
  const tasks = useContext(MfaTasksContext);
  const stepUp = useContext(StepUpContext);
  const online = io.online();
  const fresh = valueOf(read)?.[0] ?? null;
  const summary = fresh ?? (online ? null : (tasks?.last ?? null));
  const keep = tasks?.keep;
  useEffect(() => {
    if (fresh !== null) keep?.(fresh);
  }, [fresh, keep]);
  const methods = summary?.methods ?? null;
  useEffect(() => onMethods(methods), [methods, onMethods]);
  const [note, setNote] = useState<Note | null>(null);
  const [isBusy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<MfaMethod | null>(null);

  if (summary === null || tasks === null) return <ReadList read={read} emptyKey="mfa.unread">{() => null}</ReadList>;

  const run = async (work: () => Promise<Note | null>) => {
    setNote(null);
    setBusy(true);
    setNote(await work());
    setBusy(false);
  };
  const add = (kind: MfaMethod["kind"]) => void run(async () => ((await tasks.register(kind, summary.methods)) ? { key: "mfa.codes.added" } : null));
  const renew = () => void run(async () => ((await tasks.renewCodes(summary.methods)) ? { key: "mfa.codes.renewed" } : null));
  // 登録し直せば戻せるので、確認を出さずに消す
  const remove = ({ method_id, name }: MfaMethod) =>
    void run(async () => {
      const send = () => sendMfa(client, io, "mfa_methods.delete", { method_id });
      let sent = await send();
      if (sent?.ok === false && isStepUpReason(sent.reason) && stepUp !== null) {
        if (!(await stepUp({ operation: "mfa_methods.delete", reason: sent.reason }))) return null;
        sent = await send();
      }
      if (sent === null) return { key: "screens.me.failed", isAlert: true };
      // 確かめる間に登録し直すと、前の方法はもう消えている
      if (sent.ok || sent.reason === "not_found") return { key: "mfa.settings.removed", params: { name } };
      return { key: reasonKey(sent.reason), isAlert: true };
    });
  const addButtons = (passkey: MessageKey, app: MessageKey) => (
    <p>
      <Button variant="primary" needsConnection={!online} disabled={isBusy} onClick={() => add("passkey")}>
        {t(passkey)}
      </Button>{" "}
      <Button needsConnection={!online} disabled={isBusy} onClick={() => add("totp")}>
        {t(app)}
      </Button>
    </p>
  );
  const { recovery_codes_left: left } = summary;

  return (
    <section data-part="mfa">
      <p>{t("mfa.settings.lead")}</p>
      {online ? null : (
        <p className="nd-mfa-note" role="status">
          {t("mfa.settings.offline")}
        </p>
      )}
      {note === null ? null : (
        <p className={note.isAlert === true ? "nd-error" : "nd-note"} role={note.isAlert === true ? "alert" : "status"} data-part="note">
          {t(note.key, note.params)}
        </p>
      )}
      {summary.methods.some((method) => !method.usable) ? <p className="nd-mfa-note">{t("mfa.settings.moved")}</p> : null}
      {summary.methods.length === 0 ? (
        addButtons("mfa.add.passkey", "mfa.add.app")
      ) : (
        <>
          <ul className="nd-queue" aria-label={t("settings.me.mfa")}>
            {summary.methods.map((method) => (
              <MethodRow key={method.method_id} method={method} online={online} isBusy={isBusy} onRename={() => setRenaming(method)} onRemove={() => remove(method)} />
            ))}
          </ul>
          {addButtons("mfa.settings.addPasskey", "mfa.settings.addApp")}
          {summary.methods.every(({ kind }) => kind === "passkey") ? <p className="nd-note">{t("mfa.addApp")}</p> : null}
          <h2>{t("mfa.codes.title")}</h2>
          <p data-part="codes-left">{t("mfa.settings.left", { left: String(left) })}</p>
          {left > FEW_CODES ? null : (
            <p className="nd-mfa-note" data-part="few-codes">
              {t("mfa.settings.few")} {t("mfa.codes.bothLost")}
            </p>
          )}
          <Button needsConnection={!online} disabled={isBusy} onClick={renew}>
            {t("mfa.codes.renew")}
          </Button>
        </>
      )}
      {renaming === null ? null : <RenameDialog method={renaming} client={client} io={io} onClose={() => setRenaming(null)} onDone={() => setNote({ key: "mfa.settings.renamed" })} />}
    </section>
  );
}

function MethodRow({ method, online, isBusy, onRename, onRemove }: { readonly method: MfaMethod; readonly online: boolean; readonly isBusy: boolean; readonly onRename: () => void; readonly onRemove: () => void }) {
  const { t } = useI18n();
  const { method_id, name, kind, usable, created_at, last_used_at } = method;
  return (
    <li data-method={method_id}>
      <strong>{name}</strong>
      <span>{t(`mfaBanner.kinds.${kind}`)}</span>
      {usable ? null : <strong data-part="unusable">{t("mfa.settings.unusable")}</strong>}
      <span className="nd-note">
        {t("mfa.settings.created")} <TimeText iso={created_at} mode="absolute" />
      </span>
      <span className="nd-note">
        {t("mfa.settings.lastUsed")} {last_used_at === null ? t("mfa.settings.unused") : <TimeText iso={last_used_at} mode="absolute" />}
      </span>
      <Button needsConnection={!online} disabled={isBusy} aria-label={t("mfa.settings.renameOf", { name })} onClick={onRename}>
        {t("mfa.settings.rename")}
      </Button>
      <Button needsConnection={!online} disabled={isBusy} aria-label={t("mfa.settings.removeOf", { name })} onClick={onRemove}>
        {t("mfa.settings.remove")}
      </Button>
    </li>
  );
}

function RenameDialog({ method, client, io, onClose, onDone }: Ports & { readonly method: MfaMethod; readonly onClose: () => void; readonly onDone: () => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(method.name);
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const trimmed = name.trim();
  const isBlocked = isBusy || !io.online() || trimmed === "" || trimmed === method.name;
  const save = async () => {
    if (isBlocked) return;
    setBusy(true);
    const sent = await sendMfa(client, io, "mfa_methods.update", { method_id: method.method_id, name: trimmed });
    setBusy(false);
    if (sent?.ok !== true) return setError(sent === null ? "screens.me.failed" : reasonKey(sent.reason));
    onDone();
    onClose();
  };
  return (
    <FormDialog open title={t("mfa.settings.rename")} confirmLabel={t("mfa.settings.save")} confirmDisabled={isBlocked} onConfirm={() => void save()} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <TextField label={t("mfa.settings.name")} value={name} onChange={setName} saved={method.name} maxLength={NAME_MAX} />
      </form>
      {error === null ? null : (
        <p className="nd-error" role="alert">
          {t(error)}
        </p>
      )}
    </FormDialog>
  );
}
