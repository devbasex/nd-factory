import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { formatRelative } from "../../i18n/format.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { FailureSteps } from "../../ui/failure-steps.tsx";
import { Loading } from "../../ui/loading.tsx";
import { CapacityNote } from "./capacity-note.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./form.ts";
import type { ScreenReadView } from "./read.ts";
import { RefusalNextStep } from "./refusal-next-step.tsx";
import type { SettingsAction } from "./settings-action.ts";
import type { PressAsk } from "./write.ts";

// 設定のページ（R9・R11〜R13）が共有する部品。書き込みの結果の文言・照合できない間に聞くダイアログ・入力欄の検査・別の組で読む一覧の状態

// 選んでいない欄と空の欄は値を渡さず、必須の欄の空として文言を出す
const filled = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ""));

// 入力欄の値を操作の fields で検査する。外れた欄が無ければ errors は null
export function errorsOf(operation: string, values: Record<string, unknown>): { values: Record<string, unknown>; errors: FieldErrors | null } {
  const text = Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  const sent = { ...Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v !== "string" && v !== undefined)), ...filled(text) };
  return { values: sent, errors: fieldErrorsOf(checkFields(operation, sent)) };
}

// 主の読み出しと別に並べて読む一覧の、出せる行。読み込み中は loading、読めなければ unread
export function rowsOf<T>(read: ScreenReadView<T[]>): T[] | "loading" | "unread" {
  if (read.kind === "rows" || read.kind === "empty") return read.value;
  return read.kind === "loading" ? "loading" : "unread";
}

type ListStateProps = { rows: unknown[] | "loading" | "unread"; emptyKey: MessageKey; unreadKey: MessageKey; children: ReactNode };

export function ListState({ rows, emptyKey, unreadKey, children }: ListStateProps) {
  const { t } = useI18n();
  if (rows === "loading") return <Loading />;
  if (rows === "unread") return <p className="nd-note">{t(unreadKey)}</p>;
  if (rows.length === 0) return <p className="nd-note">{t(emptyKey)}</p>;
  return <ul className="nd-queue">{children}</ul>;
}

// 書き込みの結果の文言。拒まれた理由と失敗は、補足でなく誤りの見た目で出し、上限の数と次の一手があれば下に添える。part は、文言の行を指す名前
export function ActionNote({ action, part = "note" }: { action: SettingsAction; part?: string }) {
  const refused = action.note?.refused;
  const capacity = action.note?.capacity;
  return (
    <>
      <NoteText note={action.note} part={part} />
      {capacity === undefined ? null : <CapacityNote capacity={capacity} />}
      {refused === undefined ? null : <RefusalNextStep next={refused.next} busy={action.busy} onAgain={action.again} />}
    </>
  );
}

function NoteText({ note, part }: { note: SettingsAction["note"]; part: string }) {
  const { t, guideMode } = useI18n();
  if (note?.alert === true && guideMode === "beginner") {
    return (
      <div className="nd-error" role="alert" data-part={part}>
        <FailureSteps happened={t(note.key, note.params)} next={t(note.refused === undefined ? "failure.nextCheck" : "write.refused.first")} />
      </div>
    );
  }
  return note === null ? null : (
    <p className={note.alert ? "nd-error" : "nd-note"} role={note.alert ? "alert" : "status"} data-part={part}>
      {t(note.key, note.params)}
    </p>
  );
}

// 設定の項目の中で読む一覧。読めた行が 1 件以上あるときだけ children で並べ、ほかは状態の文を出す
export function ReadList<T>({ read, emptyKey, children }: { read: ScreenReadView<T[]>; emptyKey: MessageKey; children: (rows: T[]) => ReactNode }) {
  const { t, guideMode } = useI18n();
  if (read.kind === "loading") return <p className="nd-note">{t("common.loading")}</p>;
  if (read.kind === "offline") return <p className="nd-note">{t("state.offlineNotCached")}</p>;
  if (read.kind === "rows" || read.kind === "empty") return read.value.length === 0 ? <p className="nd-note">{t(emptyKey)}</p> : children(read.value);
  if (guideMode === "beginner") return <ErrorNotice code="unavailable" onRetry={read.reload} />;
  return (
    <div role="alert">
      <p>{t(reasonKey("unavailable"))}</p>
      <Button onClick={read.reload}>{t("common.retry")}</Button>
    </div>
  );
}

export function ActionNotes({ action, online, part }: { action: SettingsAction; online: boolean; part?: string }) {
  const { t } = useI18n();
  return (
    <>
      <ActionNote action={action} part={part} />
      {action.left === null ? null : (
        <p>
          <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={action.recheck}>
            {t("write.resume.recheck")}
          </Button>
        </p>
      )}
    </>
  );
}

// 照合できない間に、フロントが確かめても送ってよいと決められなかった押下を聞く。見つけたものがあれば、名前と作られた時刻と
// 「開く」「やめる」「もう 1 つ作る」を出す。内側の言葉（端末のデータ・二重に届く）を使わない
export function AskDialog({ action }: { action: SettingsAction }) {
  return action.asked === null ? null : <AskConfirm ask={action.asked.ask} onSend={action.sendAsked} onClose={action.dropAsked} />;
}

// 聞く中身（write.ts の PressAsk）を出すダイアログ。onSend は新しいキーで送る
export function AskConfirm({ ask, onSend, onClose }: { ask: PressAsk; onSend: () => void; onClose: () => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const navigate = useNavigate();
  let title: string;
  let body: string;
  let confirm: string;
  // 見つけたものを開く選択肢。開くページが無ければ出さない
  let open: { path: string; label: string } | null = null;
  if (ask.why === "found") {
    const { name, createdAt, open: path } = ask.found;
    const words = `write.check.list.${ask.words}` as const;
    title = createdAt === null ? t(`${words}.foundNoTime`, { name }) : t(`${words}.found`, { name, when: formatRelative(createdAt, i18n.now(), i18n) });
    body = t(`${words}.body`);
    confirm = t(`${words}.another`);
    open = path === null ? null : { path, label: t(`${words}.open`) };
  } else if (ask.why === "unreadable") {
    const words = `write.check.list.${ask.words}` as const;
    title = t(`${words}.unreadableTitle`);
    body = t(`${words}.unreadableBody`);
    confirm = t(`${words}.send`);
  } else {
    title = t("write.check.twice.title");
    body = t(ask.twice);
    confirm = t("write.check.twice.send");
  }
  return (
    <ConfirmDialog
      reason="duplicated"
      open
      title={title}
      body={body}
      confirmLabel={confirm}
      onConfirm={onSend}
      onClose={onClose}
      actions={
        open === null ? null : (
          <Button
            onClick={() => {
              onClose();
              void navigate(open.path);
            }}
          >
            {open.label}
          </Button>
        )
      }
    />
  );
}

// 書き込みの結果の文言と、結果の分からない件が残ったときの「確かめ直す」「新しく送る」
export function WriteNotes({ action, online, onAnew }: { action: SettingsAction; online: boolean; onAnew: () => void }) {
  const { t } = useI18n();
  return (
    <>
      <ActionNotes action={action} online={online} />
      {action.left === null ? null : (
        <p>
          <Button needsConnection={!online} disabled={action.busy} onClick={onAnew}>
            {t("write.resume.anew")}
          </Button>
        </p>
      )}
    </>
  );
}

// 新しいキーで送る前の確認。照合できない間に聞く押下と、残った件があるときの「新しく送る」
export function WriteDialogs({ action, anew, onAnew, onClose }: { action: SettingsAction; anew: boolean; onAnew: () => void; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <>
      <AskDialog action={action} />
      <ConfirmDialog
        reason="duplicated"
        open={anew}
        title={t("write.resume.title")}
        body={t("write.resume.body")}
        confirmLabel={t("write.resume.anew")}
        onConfirm={() => {
          onClose();
          onAnew();
        }}
        onClose={onClose}
      />
    </>
  );
}

/**
 * 書きかけを残してやめた後の知らせと「入力に戻る」（fewer-actions.md の確認の一覧の 15・26）。入力は呼び手がページの状態にだけ持ち、端末に保存しない。
 * bodyKey は、何を残したかの文。押すと onRestore で、同じ欄を同じ入力で開き直す
 */
export function KeptNote({ bodyKey = "settings.kept.cancelled", onRestore }: { bodyKey?: MessageKey; onRestore: () => void }) {
  const { t } = useI18n();
  return (
    <p className="nd-note" role="status" data-part="kept">
      {t(bodyKey)} <Button onClick={onRestore}>{t("settings.kept.back")}</Button>
    </p>
  );
}
