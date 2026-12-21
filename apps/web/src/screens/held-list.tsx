import { OPERATIONS } from "@nd-factory/contracts/operations";
import { useCallback, useEffect, useRef, useState } from "react";
import { generatePath, Link } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { fieldLabelKey, type MessageKey, operationKey } from "../i18n/translate.ts";
import type { HeldStore, HeldView } from "../offline/held-store.ts";
import type { HeldCheck } from "../offline/outbox.ts";
import type { unreadableQuarantine } from "../offline/quarantine.ts";
import { projectSettingsPath, routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { DetailList, type DetailListProps } from "../ui/detail-list.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { answerItems } from "./shared/approval-answer.tsx";

// 保留の一覧。送らなかった件と拒まれた件を出し、本人が確認のダイアログで確定した件だけを破棄する。
// 1 件ごとに、何への操作か（依頼の題・プロジェクト・種類・押した時刻）・送った内容（項目の名前つき）・対象を開く口を出す。
// 中身は、対象を今の権限で見られると確かめられたときだけ出す

// 枠が読んだプロジェクトの名前と割り当て先のチーム。読めていなければ空
export type HeldPlaces = { projectNames: ReadonlyMap<string, string>; projectTeams: ReadonlyMap<string, string> | null };

export type HeldListProps = {
  store: HeldStore;
  // 持ち主の読めない隔離の件。access token を取り直すまでは null
  quarantined: Extract<Awaited<ReturnType<typeof unreadableQuarantine>>, object> | null;
  open: boolean;
  // 出す項目。見られる対象の記録で絞り、セッションの照合が外れたら stale
  read: () => Promise<HeldView[] | "stale">;
  // 結果の分からない記録を確かめ直す。開いたときに 1 度呼び、終わったら読み直す
  recheck?: () => Promise<void>;
  places?: HeldPlaces;
  // 見られる対象の記録が書き換わるたびに増える
  authzMark: number;
  onClose: () => void;
  onChanged: () => void;
  // このタブの利用者かセッションが替わっていた
  onStale: () => void;
};

type Target = { answerTag: string; quarantined: boolean };
type Content = NonNullable<HeldView["content"]>;

const NO_PLACES: HeldPlaces = { projectNames: new Map(), projectTeams: null };

// 記録の対象の ID。直の送信の記録はルートの ID の組の JSON、送る列の件は操作の対象の欄の値そのもの
function idsOf(operation: string, targetId: string): Record<string, string> {
  try {
    const pairs: unknown = JSON.parse(targetId);
    if (Array.isArray(pairs)) return Object.fromEntries(pairs.filter((p): p is [string, string] => Array.isArray(p) && p.length === 2 && typeof p[1] === "string"));
  } catch {
    // 送る列の件の対象の ID は JSON でない
  }
  const field = OPERATIONS.find((o) => o.name === operation)?.targetId;
  return field == null ? {} : { [field]: targetId };
}

// 対象を開く場所。承認の回答は依頼の詳細、プロジェクトに属するほかの操作はプロジェクトの設定。決められなければ null
function openPathOf(operation: string, content: Content, places: HeldPlaces): string | null {
  const ids = idsOf(operation, content.targetId);
  const projectId = content.projectId ?? ids["project_id"] ?? null;
  if (projectId === null) return null;
  const approvalId = ids["approval_id"];
  if (operation === "approvals.answer" && approvalId !== undefined) return generatePath(routePath("R6"), { projectId, approvalId });
  const teamId = places.projectTeams?.get(projectId);
  return teamId === undefined ? null : projectSettingsPath(teamId, projectId);
}

type Translate = ReturnType<typeof useI18n>["t"];

// 送った内容を、項目の名前つきで並べる。承認の回答は答えの語の文言にし、名前の無い欄と ID の欄は出さない
function sentItems(t: Translate, operation: string, input: unknown): DetailListProps["items"] {
  if (typeof input !== "object" || input === null) return [];
  const values = input as Record<string, unknown>;
  if (operation === "approvals.answer" && typeof values["answer"] === "string") {
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    return answerItems(t, { word: values["answer"], option: text(values["option"]), reason: text(values["reason"]), step: typeof values["step"] === "number" ? values["step"] : null });
  }
  return Object.entries(values).flatMap(([field, value]) => {
    const key = fieldLabelKey(operation, field);
    if (key === null || field.endsWith("_id") || (typeof value !== "string" && typeof value !== "number")) return [];
    return [{ name: t(key), value: String(value) }];
  });
}

// 題を読めないときの理由
const noTitleKey = (checked: HeldCheck | undefined): MessageKey => (checked === undefined ? "held.noTitle.unchecked" : "held.noTitle.unreadable");

function Held({ view, places, onDiscard, onOpen }: { view: HeldView; places: HeldPlaces; onDiscard: () => void; onOpen: () => void }) {
  const { t } = useI18n();
  const { operation, content } = view;
  const checked = content?.checked;
  const path = operation === undefined || content === null ? null : openPathOf(operation, content, places);
  const projectName = content?.projectId == null ? undefined : places.projectNames.get(content.projectId);
  const sent = operation === undefined || content === null ? [] : sentItems(t, operation, content.input);
  const answer = checked?.state === "answered" ? checked.answer : null;
  return (
    <li className="nd-held-item" data-held-state={checked?.state}>
      <p data-part="held-reason">{checked === undefined || checked.state === "unreadable" ? t(`held.reason.${view.holdReason}`) : t(`held.check.${checked.state}`)}</p>
      {operation === undefined ? (
        <p>
          {t("held.unreadable")}（{t(`held.kind.${view.unreadableKind!}`)}）
        </p>
      ) : (
        <DetailList
          items={[
            ...(content === null || operation !== "approvals.answer"
              ? []
              : [{ name: t("held.items.title"), value: checked?.title ?? <span data-part="held-no-title">{t(noTitleKey(checked))}</span> }]),
            ...(projectName === undefined ? [] : [{ name: t("held.items.project"), value: projectName }]),
            { name: t("held.items.kind"), value: t(operationKey(operation)) },
            { name: t("held.items.pressedAt"), value: <TimeText iso={new Date(view.pressedAt!).toISOString()} mode="absolute" /> },
          ]}
        />
      )}
      {content === null ? (
        operation === undefined ? null : <p className="nd-note">{t("held.hidden")}</p>
      ) : (
        <>
          {sent.length === 0 ? null : (
            <section data-part="held-sent">
              <h3>{t("held.sent")}</h3>
              <DetailList items={sent} />
            </section>
          )}
          {answer === null ? null : (
            <section data-part="held-answered">
              <h3>{t("held.answered")}</h3>
              <DetailList
                items={[
                  ...answerItems(t, answer),
                  { name: t("screens.decision.items.answeredBy"), value: answer.answered_by_name },
                  { name: t("screens.decision.items.answeredAt"), value: <TimeText iso={answer.answered_at} mode="absolute" /> },
                ]}
              />
            </section>
          )}
          {path === null ? null : (
            <Link to={path} data-part="held-open" onClick={onOpen}>
              {t("held.open")}
            </Link>
          )}
        </>
      )}
      <Button onClick={onDiscard}>{t("held.discard")}</Button>
    </li>
  );
}

const hidden = (view: HeldView): HeldView => ({ ...view, content: null });

// 読み出した項目と、読み出しを始めたときの記録の世代
type Loaded = { mark: number; views: HeldView[] };

function OpenList({ store, quarantined, read, recheck, places = NO_PLACES, authzMark, onClose, onChanged, onStale }: HeldListProps) {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<Loaded>({ mark: authzMark, views: [] });
  const [target, setTarget] = useState<Target | null>(null);
  const [failed, setFailed] = useState(false);
  useUnsaved(true);
  // 後に始めた読み出しの結果だけを出す
  const latest = useRef(0);

  const stale = useCallback(() => {
    setLoaded((prev) => ({ ...prev, views: [] }));
    onClose();
    onStale();
  }, [onClose, onStale]);

  const reload = useCallback(async () => {
    const run = ++latest.current;
    const mark = authzMark;
    const next = await read().catch(() => null);
    if (run !== latest.current) return;
    if (next === "stale") return stale();
    // 読めなければ、中身を出さない
    setLoaded((prev) => (next === null ? { mark: prev.mark, views: prev.views.map(hidden) } : { mark, views: next }));
  }, [read, stale, authzMark]);
  // 記録が書き換わった（見られるプロジェクトや割り当てが変わった）後のレンダーでは、新しい世代で
  // 読み直した結果が届くまで中身を出さない。副作用で隠すのを待たず、描く時点で世代を比べる
  const views = loaded.mark === authzMark ? loaded.views : loaded.views.map(hidden);
  // 件数が変わるたびに quarantined が新しくなるので、そのたびに読み直す
  useEffect(() => void reload(), [reload, quarantined, authzMark, onChanged]);
  // 開いたときに結果の分からない記録を確かめ直し、終わったら読み直す。届いたと分かった件は一覧から消える
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (recheck === undefined) return;
    let live = true;
    void recheck().then(() => {
      if (live) void reloadRef.current();
    });
    return () => {
      live = false;
    };
  }, [recheck]);

  async function discard({ answerTag, quarantined: isolated }: Target) {
    setTarget(null);
    setFailed(false);
    try {
      const done = isolated ? await quarantined!.discard(answerTag) : await store.discard(answerTag);
      if (done === "stale") return stale();
      await reload();
      onChanged();
    } catch {
      setFailed(true);
    }
  }

  return (
    <section className="nd-held" role="dialog" aria-label={t("held.title")}>
      <h2>{t("held.title")}</h2>
      {failed ? (
        <p className="nd-error" role="alert">
          {t("held.discardFailed")}
        </p>
      ) : null}
      <ul>
        {views.map((view) => (
          <Held key={view.answerTag} view={view} places={places} onOpen={onClose} onDiscard={() => setTarget({ answerTag: view.answerTag, quarantined: false })} />
        ))}
        {quarantined?.items.map(({ answerTag, kind }) => (
          <li className="nd-held-item" key={answerTag}>
            <p>
              {t("held.unreadable")}（{t(`held.kind.${kind}`)}）
            </p>
            <Button onClick={() => setTarget({ answerTag, quarantined: true })}>{t("held.discard")}</Button>
          </li>
        ))}
      </ul>
      <Button onClick={onClose}>{t("common.close")}</Button>
      <ConfirmDialog
        reason="lost"
        open={target !== null}
        title={t("held.discardTitle")}
        body={t("held.discardBody")}
        confirmLabel={t("held.discard")}
        onConfirm={() => void discard(target!)}
        onClose={() => setTarget(null)}
      />
    </section>
  );
}

export function HeldListDialog(props: HeldListProps) {
  return props.open ? <OpenList {...props} /> : null;
}
