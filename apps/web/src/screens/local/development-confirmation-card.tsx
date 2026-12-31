import type { ConfirmedDestination, DevelopmentConfirmationCard as Card } from "@nd-factory/contracts/development/confirmation";
import { imageTypeOf } from "@nd-factory/contracts/image-type";
import { contentDigest } from "@nd-factory/core/development/content-digest";
import { fromBase64 } from "@nd-factory/core/editor-relay";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { developmentConfirmationOf } from "../../transcript/development-confirmation.ts";
import type { AssistantBlock } from "../../transcript/types.ts";
import { Button } from "../../ui/button.tsx";
import { DetailList } from "../../ui/detail-list.tsx";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// 開発への移行で渡すものの確認のカード（issues/3476/design.md の「渡してよい印」）。ndf-home の決まったコミットの文書を読んで全文を見せ、
// 「この内容で渡す」で、見せた中身の要約値に印を付ける。文書は書かれたままの文字で出す。整えて描くと、コメントやリンクの先が隠れる

type Block = Extract<AssistantBlock, { type: "tool_use" }>;
type Confirmation = ListRow<"development_confirmations.list">;
type Content = { readonly bytes: Uint8Array; readonly shown: { readonly text: string } | { readonly image: Blob } };
type Contents = ReadonlyMap<string, Content>;

/** カードが API を呼ぶ口。渡していない所（読むだけの会話）では、送り先と一覧だけを出す */
export type ConfirmationAccess = { readonly client: RouteClient<"R17">; readonly io: ScreenIo; readonly returnTo: string };
export const DevelopmentConfirmationContext = createContext<ConfirmationAccess | null>(null);

const WITHHELD = "withheld.md";
const DOCUMENTS = "files/";
const ISSUES = "issues/";
const MESSAGE = "message.md";

/** folder の中の 1 つを、カードのコミットの版で読む。読めなければ投げる */
async function readFile(client: RouteClient<"R17">, { project_id, repository, commit, folder }: Card["source"], path: string): Promise<Content> {
  const item = { project_id, repository, commit, path: `${folder}/${path}` };
  if (imageTypeOf(path) !== null) {
    const reply = await client.call("documents.image", [item]);
    const result = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    if (result?.ok !== true) throw new Error("渡す画像を読めない");
    const bytes = fromBase64(result.item.data);
    return { bytes, shown: { image: new Blob([bytes], { type: result.item.media_type }) } };
  }
  const reply = await client.call("documents.get", [item]);
  const result = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
  if (result?.ok !== true) throw new Error("渡す文書を読めない");
  return { bytes: new TextEncoder().encode(result.item.text), shown: { text: result.item.text } };
}

/** カードの中身の全部。1 つでも読めなければ failed で、一部だけを見せて確認させない */
function useContents(card: Card, client: RouteClient<"R17"> | undefined): { readonly contents: Contents | null; readonly failed: boolean; readonly retry: () => void } {
  const [state, setState] = useState<{ readonly contents: Contents | null; readonly failed: boolean }>({ contents: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (client === undefined) return;
    let isGone = false;
    setState({ contents: null, failed: false });
    Promise.all([...card.files, WITHHELD].map(async (path) => [path, await readFile(client, card.source, path)] as const)).then(
      (read) => {
        if (!isGone) setState({ contents: new Map(read), failed: false });
      },
      () => {
        if (!isGone) setState({ contents: null, failed: true });
      },
    );
    return () => {
      isGone = true;
    };
  }, [card, client, attempt]);
  return { ...state, retry: () => setAttempt((count) => count + 1) };
}

/** 見つけた所の行の文。行の数え方は、検査（packages/core/src/development/document-check.ts）とそろえる。まだ読めていないか、行の無い所（ファイルの名前・画像）なら null */
function lineOf(content: Content | undefined, line: number | null): string | null {
  if (content === undefined || line === null || !("text" in content.shown)) return null;
  return content.shown.text.split(/\r\n|\r|\n/u)[line - 1]?.trim() ?? null;
}

export function DevelopmentConfirmationCard({ block }: { block: Block }) {
  const card = useMemo(() => developmentConfirmationOf(block.result), [block.result]);
  return card === null ? null : <Shown card={card} />;
}

function Shown({ card }: { card: Card }) {
  const { t } = useI18n();
  const access = useContext(DevelopmentConfirmationContext);
  const { contents, failed, retry } = useContents(card, access?.client);
  const { destination, files, findings } = card;
  const digest = useMemo(() => (contents === null ? null : contentDigest(files.map((path) => ({ path, bytes: contents.get(path)!.bytes })))), [files, contents]);
  const under = (folder: string) => files.filter((path) => path.startsWith(folder));
  const readers = t(`local.handoff.readers.${destination.visibility}`);
  return (
    <section className="nd-handoff-card" aria-label={t("local.handoff.title")}>
      <h3>{t("local.handoff.title")}</h3>
      <p className="nd-note">{t("local.handoff.lead")}</p>
      <DetailList
        items={[
          { name: t("local.handoff.repository"), value: destination.repository.name },
          { name: t("local.handoff.visibility"), value: destination.visibility === "public" ? <strong>{readers}</strong> : readers },
          { name: t("local.handoff.project"), value: destination.project.name },
          { name: t("local.handoff.team"), value: destination.team.name },
        ]}
      />
      {/* 決めてほしい所を、文書より先に出す */}
      {findings.length === 0 ? null : (
        <section data-part="findings">
          <h4>{t("local.handoff.findings", { count: findings.length })}</h4>
          <p className="nd-note">{t("local.handoff.findingsNote")}</p>
          <ul>
            {findings.map(({ path, line }, i) => {
              const text = lineOf(contents?.get(path), line);
              return (
                <li key={i}>
                  {line === null ? path : t("local.handoff.finding", { path, line })}
                  {text === null ? null : (
                    <>
                      : <code>{text}</code>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <Files part="documents" title={t("local.handoff.documents")} paths={under(DOCUMENTS)} nameOf={(path) => path.slice(DOCUMENTS.length)} contents={contents} />
      <Files part="issues" title={t("local.handoff.issues")} paths={under(ISSUES)} contents={contents} />
      <Files part="message" title={t("local.handoff.message")} paths={files.filter((path) => path === MESSAGE)} contents={contents} />
      <Files part="withheld" title={t("local.handoff.withheld")} note={t("local.handoff.withheldNote")} paths={[WITHHELD]} contents={contents} />
      {access === null ? <p className="nd-note">{t("local.handoff.readOnly")}</p> : null}
      {access !== null && contents === null && !failed ? <p className="nd-note">{t("local.handoff.loading")}</p> : null}
      {failed ? (
        <p role="alert">
          {t("local.handoff.unread")} <Button onClick={retry}>{t("local.handoff.retry")}</Button>
        </p>
      ) : null}
      {access === null || digest === null ? null : <Confirm access={access} destination={destination} digest={digest} />}
    </section>
  );
}

type FilesProps = { part: string; title: string; note?: string; paths: readonly string[]; nameOf?: (path: string) => string; contents: Contents | null };

function Files({ part, title, note, paths, nameOf = (path) => path, contents }: FilesProps) {
  if (paths.length === 0) return null;
  return (
    <section data-part={part}>
      <h4>{title}</h4>
      {note === undefined ? null : <p className="nd-note">{note}</p>}
      {paths.map((path) => {
        const content = contents?.get(path);
        return content === undefined ? (
          <p key={path}>{nameOf(path)}</p>
        ) : (
          <details key={path}>
            <summary>{nameOf(path)}</summary>
            {"text" in content.shown ? <pre className="nd-handoff-text">{content.shown.text}</pre> : <Picture blob={content.shown.image} name={nameOf(path)} />}
          </details>
        );
      })}
    </section>
  );
}

function Picture({ blob, name }: { blob: Blob; name: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const url = URL.createObjectURL(blob);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return src === null ? null : <img src={src} alt={name} />;
}

const isSameDestination = (a: ConfirmedDestination | null, b: ConfirmedDestination): boolean =>
  a !== null && a.repository_id === b.repository_id && a.visibility === b.visibility && a.project_id === b.project_id && a.team_id === b.team_id;

// カードを出した後に渡す先が変わったときは、押し直しても通らないので、出し直しを頼む文にする
const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "state_mismatch" ? "local.handoff.changed" : reasonKey(reason));

/** 読み終えた中身の要約値に印を付ける。もう付いていれば、そのことを出す */
function Confirm({ access: { client, io, returnTo }, destination, digest }: { access: ConfirmationAccess; destination: Card["destination"]; digest: string }) {
  const { t } = useI18n();
  const seen: ConfirmedDestination = { repository_id: destination.repository.id, visibility: destination.visibility, project_id: destination.project.project_id, team_id: destination.team.team_id };
  const spec = useMemo(
    (): ReadSpec<"R17", Confirmation[]> => ({
      reads: [{ op: "development_confirmations.list", item: { digest } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<Confirmation>(parts["development_confirmations.list"]),
    }),
    [digest, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.handoff.failed", rejectedKey });
  const online = io.online();
  if ((valueOf(read) ?? []).some((row) => row.valid && isSameDestination(row.destination, seen))) return <p role="status">{t("local.handoff.confirmed")}</p>;
  const { repository_id, project_id, visibility, team_id } = seen;
  return (
    <>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      <Button
        variant="primary"
        needsConnection={!online}
        busy={action.busy}
        onClick={() => action.run("development_confirmations.create", { digest, repository_id, project_id, seen: { visibility, team_id } }, { ids: {} }, "local.handoff.confirmed", read.reload)}
      >
        {t("local.handoff.confirm")}
      </Button>
    </>
  );
}
