import type { EditorFileTarget } from "@nd-factory/core/editor-relay";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { useEvery } from "../shared/poll.ts";
import { classifyDirect } from "../shared/write.ts";
import { blockOfRefusal, EDITOR_BLOCKS, EDITOR_DROP_WAIT_MS, EDITOR_EXTEND_INTERVAL_MS, type EditorBlock, editorBlockOf, placeNoteOf } from "./editor-state.ts";

// セッションのエディターのパネル（docs/nd-factory/detail/web-screens.md の「エディターのパネル」）。
// 開く操作で接続チケットを受け、エディターのオリジンの読み込むページだけを枠に開き、チケットと開くファイルと行を postMessage で渡す。
// 宛先のオリジンは開く操作が返したエディターのオリジンに決め、受ける知らせも、そのオリジンの枠からのものだけにする。どれも URL には入れない

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;

/** 開いたエディター。ticket は 60 秒で切れ、1 回だけ使える */
type Opened = { readonly editor_id: string; readonly editor_origin: string; readonly ticket: string };

/** 画面のファイルの名前から開く求め。seq は押した回数で、同じファイルを続けて押しても届くようにする */
export type EditorRequest = { readonly target: EditorFileTarget; readonly seq: number };

// 読み込むページとの postMessage の種類（apps/web/src/editor-page/protocol.ts の EDITOR_MESSAGES と同じ値）
const MESSAGES = { ready: "nd-editor.ready", ticket: "nd-editor.ticket", closed: "nd-editor.closed", linked: "nd-editor.linked", open: "nd-editor.open", opened: "nd-editor.opened" } as const;

type EditorPanelProps = {
  client: LocalClient;
  machine: MachineRow | null;
  container: ContainerRow;
  // 会話が作業中。エディターは読むだけになる
  working: boolean;
  request: EditorRequest | null;
  // セッションの「再開」のボタン。止まっているときに出す
  resume: ReactNode;
};

/** 開く操作を呼び、開いたエディターか、断った理由を返す */
async function openEditor(client: LocalClient, container: ContainerRow): Promise<Opened | EditorBlock> {
  const reply = await client.call("session_editors.open", [{ machine_id: container.machine_id, session_id: container.session_id }]);
  if (reply.kind === "aborted") return "failed";
  const verdict = classifyDirect(reply, false);
  // 確定したアイテムの結果は `{ ok, item }` の形
  if (verdict.kind === "confirmed") return verdict.item["item"] as Opened;
  return blockOfRefusal(verdict.kind === "rejected" ? verdict.reason : undefined);
}

/** 開けない理由と次の操作 */
function EditorBlockNotice({ block, machine, resume, onForce, onRetry }: { block: EditorBlock; machine: MachineRow | null; resume: ReactNode; onForce: () => void; onRetry: () => void }) {
  const { t } = useI18n();
  const { message, next } = EDITOR_BLOCKS[block];
  const settings = machineSettingsPath(machine?.machine_id);
  return (
    <div className="nd-editor-block" role="status" data-editor-block={block}>
      <p>{t(message)}</p>
      {next === "resume" ? resume : null}
      {next === "machine" ? <Link to={settings}>{t("local.editor.machineSettings")}</Link> : null}
      {next === "steps" ? <Link to={settings}>{t("local.notices.updateSteps")}</Link> : null}
      {next === "force" ? <Button onClick={onForce}>{t("local.editor.openAnyway")}</Button> : null}
      {next === "reconnect" ? <Button onClick={onRetry}>{t("local.editor.reconnect")}</Button> : null}
      {next === "retry" ? <Button onClick={onRetry}>{t("common.retry")}</Button> : null}
    </div>
  );
}

export function EditorPanel({ client, machine, container, working, request, resume }: EditorPanelProps) {
  const { t } = useI18n();
  const [memoryConfirmed, setMemoryConfirmed] = useState(false);
  const [refused, setRefused] = useState<EditorBlock | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  // 枠を作り直した回数。「接続し直す」で、新しい読み込むページを開く
  const [round, setRound] = useState(0);
  const [note, setNote] = useState<MessageKey | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const linked = useRef(false);
  const opening = useRef(false);
  const waiting = useRef<EditorRequest | null>(null);
  const sentSeq = useRef(0);
  const dropTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const editorId = useRef<string | null>(null);
  // 空きのメモリは開く前だけ見る。開いた後に減っても閉じない
  const before = editorBlockOf(container, machine, memoryConfirmed || opened !== null);
  const block = before ?? refused;

  const close = useCallback(() => {
    const id = editorId.current;
    editorId.current = null;
    if (id !== null) void client.call("session_editors.close", [{ machine_id: container.machine_id, session_id: container.session_id, editor_id: id as never }]).catch(() => undefined);
  }, [client, container.machine_id, container.session_id]);

  const openedOrigin = opened?.editor_origin ?? null;
  // 新しいチケットを受ける。枠が開いていれば、そのまま読み込むページへ渡し、中継へつなぎ直させる
  const open = useCallback(async () => {
    if (opening.current) return;
    opening.current = true;
    try {
      const result = await openEditor(client, container);
      if (typeof result === "string") {
        setRefused(result);
        return;
      }
      close();
      editorId.current = result.editor_id;
      setRefused(null);
      setOpened(result);
      // つなぎ直し。読み込むページはもう開いていて、受けられると知らせ直さないので、新しいチケットをそのまま渡す
      if (openedOrigin !== null && openedOrigin === result.editor_origin) frame.current?.contentWindow?.postMessage({ type: MESSAGES.ticket, ticket: result.ticket }, result.editor_origin);
    } catch {
      setRefused("failed");
    } finally {
      opening.current = false;
    }
  }, [client, container, close, openedOrigin]);

  // 開く前に分かる理由が無ければ開く。再開した後と「それでも開く」の後も、そのまま開く
  const shouldOpen = before === null && refused === null && opened === null;
  useEffect(() => {
    if (shouldOpen) void open();
  }, [shouldOpen, open, round]);

  // 開いた後にセッションが止まったかマシンが離れたら、そのエディターは API が閉じる。動き出したら新しく開く
  useEffect(() => {
    if (before === null || opened === null) return;
    clearTimeout(dropTimer.current);
    linked.current = false;
    close();
    setOpened(null);
  }, [before, opened, close]);

  // 開いている間は、10 分ごとに結んだ接続の期限を延ばす（裏のタブでも）。延ばせなかった（もう閉じた）ときは、中継が切った知らせで開き直す
  const extend = useCallback(() => {
    const id = editorId.current;
    if (id !== null) void client.call("session_editors.extend", [{ machine_id: container.machine_id, session_id: container.session_id, editor_id: id as never }]).catch(() => undefined);
  }, [client, container.machine_id, container.session_id]);
  useEvery(extend, opened !== null, EDITOR_EXTEND_INTERVAL_MS);

  // 閉じたら、エディターを閉じて中継の両方の接続を切る
  useEffect(() => () => {
    clearTimeout(dropTimer.current);
    close();
  }, [close]);

  const send = useCallback((target: EditorFileTarget, origin: string) => {
    setNote(null);
    frame.current?.contentWindow?.postMessage({ type: MESSAGES.open, path: target.path, line: target.line, issue: target.issue }, origin);
  }, []);

  // ファイルの名前から開く求め。つながっていれば渡し、つながる前なら、つながったときに渡す
  useEffect(() => {
    if (request === null || request.seq === sentSeq.current) return;
    sentSeq.current = request.seq;
    waiting.current = request;
    if (linked.current && opened !== null) {
      waiting.current = null;
      send(request.target, opened.editor_origin);
    }
  }, [request, opened, send]);

  // 読み込むページからの知らせ。開いたエディターのオリジンの、この枠からのものだけを受ける
  useEffect(() => {
    if (opened === null) return;
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (event.origin !== opened.editor_origin || target === null || target === undefined || event.source !== target) return;
      const type = (event.data as { type?: unknown } | null)?.type;
      if (type === MESSAGES.ready) target.postMessage({ type: MESSAGES.ticket, ticket: opened.ticket }, opened.editor_origin);
      else if (type === MESSAGES.linked) {
        linked.current = true;
        clearTimeout(dropTimer.current);
        setRefused((last) => (last === "dropped" ? null : last));
        const next = waiting.current;
        waiting.current = null;
        if (next !== null) send(next.target, opened.editor_origin);
      } else if (type === MESSAGES.closed) {
        // VS Code はつなぎ直しを待つ。新しいチケットを渡し、30 秒戻らなければ、つながらないことを出す
        linked.current = false;
        clearTimeout(dropTimer.current);
        dropTimer.current = setTimeout(() => setRefused("dropped"), EDITOR_DROP_WAIT_MS);
        void open();
      } else if (type === MESSAGES.opened) {
        const place = (event.data as { place?: unknown }).place;
        setNote(placeNoteOf(request?.target.issue ?? null, place === "worktree" || place === "main" ? place : null));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [opened, open, send, request]);

  const retry = () => {
    clearTimeout(dropTimer.current);
    linked.current = false;
    close();
    setRefused(null);
    setOpened(null);
    setRound((n) => n + 1);
  };

  return (
    <div className="nd-editor" data-part="editor">
      {working ? (
        <p className="nd-note" role="status" data-part="editor-readonly">
          {t("local.editor.readonly")}
        </p>
      ) : null}
      {note === null ? null : (
        <p className="nd-note" role="status" data-part="editor-note">
          {t(note)}
        </p>
      )}
      {block === null ? null : <EditorBlockNotice block={block} machine={machine} resume={resume} onForce={() => setMemoryConfirmed(true)} onRetry={retry} />}
      {/* 中継が切れて戻らない間も、VS Code の画面は残す（つなぎ直せば続きから使える） */}
      {opened === null || (block !== null && block !== "dropped") ? null : (
        <iframe key={round} ref={frame} className="nd-editor-frame" src={`${opened.editor_origin}/`} title={t("local.panel.editor")} allow="clipboard-read; clipboard-write" referrerPolicy="no-referrer" />
      )}
    </div>
  );
}
