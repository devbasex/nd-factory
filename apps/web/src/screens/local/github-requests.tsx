import { PUBLICATION_BODY_MAX, type GithubPublication } from "@nd-factory/contracts/rows/local";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { FormDialog } from "../../ui/form-dialog.tsx";
import { GithubRef } from "../../ui/github-ref.tsx";
import { MenuItem } from "../../ui/menu.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { useMarkedReload } from "../shared/change-marks.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog, ReadList } from "../shared/settings-parts.tsx";
import { FoldedText } from "./tool-view.tsx";

// ミッションのセッションが GitHub へ書く前の、本人への依頼のカード（docs/nd-factory/mission-work.md の「読み書きの範囲と守り」、I39・I45）。
// 会話の末尾には、本人がすることの残る依頼だけを出す。効いている許可と済んだ依頼は、見出しの「⋯」から開くダイアログに出す（#2044）。
// 書き込み先の許可は後から取り消せるので、確認のダイアログを挟まない。公開と internal のリポジトリへ出す文は、本人が読んだ印を付けた文だけを送る

type Request = ListRow<"github_requests.list">;
type Publishing = Request & { publication: GithubPublication };
type Decision = "allow" | "deny" | "posted" | "not_posted";
type Answer = (request: Request, decision: Decision, read: { visibility: Request["visibility"]; publication: GithubPublication } | null) => void;
type Client = RouteClient<"R17">;
type Target = { machineId: string; sessionId: string; returnTo: string };

/** 依頼と、出した結果を読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;
/** 済んだ結果を、会話の末尾に見せておく長さ（ミリ秒） */
const RESULT_MS = 60_000;
/** GitHub の Issue の題の上限 */
const TITLE_MAX = 256;

const STATES: Record<Request["state"], { tone: Tone; labelKey: MessageKey }> = {
  asked: { tone: "waiting", labelKey: "local.github.states.asked" },
  allowed: { tone: "done", labelKey: "local.github.states.allowed" },
  denied: { tone: "stopped", labelKey: "local.github.states.denied" },
  sending: { tone: "running", labelKey: "local.github.states.sending" },
  sent: { tone: "done", labelKey: "local.github.states.sent" },
  failed: { tone: "failed", labelKey: "local.github.states.failed" },
};
/** 出せたか分からない文の印。出せなかった文と分ける */
const UNKNOWN: (typeof STATES)[Request["state"]] = { tone: "waiting", labelKey: "local.github.states.unknown" };
const DONE_NOTES: Record<Exclude<Decision, "allow">, MessageKey> = { deny: "local.github.deniedNote", posted: "local.github.postedNote", not_posted: "local.github.notPostedNote" };
/** 題で絞る検索の語の長さ。GitHub の検索の上限（256 文字）に収める */
const SEARCH_MAX = 200;
const PROBLEMS: Record<NonNullable<Request["problem"]>, MessageKey> = {
  repository_changed: "local.github.problems.repository_changed",
  failed: "local.github.problems.failed",
  unknown: "local.github.problems.unknown",
};

/** 出せなかった文の本文を、畳んで見せる長さ */
const BODY_FOLD = { lines: 5, chars: 400 };

const repositoryUrl = (repository: string): string => `https://github.com/${repository}`;
const issuesUrl = (repository: string): string => `${repositoryUrl(repository)}/issues`;

/** 出せなかった理由ごとの、確かめる先。出せたか分からない Issue は、題で絞った一覧で探す */
function placeOf(problem: NonNullable<Request["problem"]>, repository: string, publication: GithubPublication | null): string {
  if (publication === null || problem === "repository_changed") return repositoryUrl(repository);
  if (publication.action === "comment") return `${issuesUrl(repository)}/${publication.number}`;
  if (problem === "failed") return repositoryUrl(repository);
  return `${issuesUrl(repository)}?${new URLSearchParams({ q: `is:issue in:title "${publication.title.replaceAll('"', " ").slice(0, SEARCH_MAX)}"` })}`;
}

const isPublishing = (request: Request): request is Publishing => request.publication !== null;

/** 効いている、書き込み先の許可か */
const isGranted = (request: Request): boolean => request.state === "allowed" && !isPublishing(request);
/** 会話の末尾に出す依頼か。答えを待つもの・送るもの（許した後、PC が受け取る前を含む）・閉じていない、出せなかったか分からないもの */
const isOpen = (request: Request): boolean =>
  request.state === "asked" || request.state === "sending" || (request.state === "allowed" && isPublishing(request)) || (request.state === "failed" && !request.dismissed);

function useGithubRequests(client: Client, io: ScreenIo, { machineId, sessionId, returnTo }: Target) {
  const spec = useMemo(
    (): ReadSpec<"R17", Request[]> => ({
      reads: [{ op: "github_requests.list", item: { machine_id: machineId, session_id: sessionId } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<Request>(parts["github_requests.list"]),
    }),
    [machineId, sessionId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useMarkedReload(read, { machineId, containerId: sessionId, number: "cards" }, POLL_MS, io);
  return read;
}

function useAnswer(client: Client, io: ScreenIo, { machineId, sessionId, returnTo }: Target, reload: () => void) {
  const action = useSettingsAction(client, io, { returnTo, failed: "local.github.failed", reload });
  const ctx = { ids: { machine_id: machineId, session_id: sessionId } };
  const answer: Answer = (request, decision, seen) =>
    action.run(
      "github_requests.answer",
      { request_id: request.request_id, decision, read: seen },
      ctx,
      decision !== "allow" ? DONE_NOTES[decision] : seen === null ? "local.github.allowedNote" : "local.github.publishNote",
    );
  const dismiss = (request: Request) => action.run("github_requests.dismiss", { request_id: request.request_id }, ctx, "local.github.dismissedNote");
  return { action, answer, dismiss };
}

// 会話を開いている間に出し終えた文。結果とリンクを RESULT_MS の間だけ見せる
function useJustSent(requests: readonly Request[] | null): readonly Request[] {
  const open = useRef(new Set<string>());
  const [sent, setSent] = useState<readonly string[]>([]);
  useEffect(() => {
    const landed: string[] = [];
    for (const request of requests ?? []) {
      if (isOpen(request)) open.current.add(request.request_id);
      else if (open.current.delete(request.request_id) && request.state === "sent") landed.push(request.request_id);
    }
    if (landed.length > 0) setSent((prev) => [...prev, ...landed]);
  }, [requests]);
  useEffect(() => {
    if (sent.length === 0) return;
    const timer = window.setTimeout(() => setSent([]), RESULT_MS);
    return () => window.clearTimeout(timer);
  }, [sent]);
  return (requests ?? []).filter((request) => sent.includes(request.request_id));
}

// 済んだ操作の文言を、RESULT_MS の後に消す。エラーと、確かめ直しの要るものは残す
function useFadingNote({ note, busy, left, setNote }: SettingsAction): void {
  const fades = note !== null && !note.alert && !busy && left === null;
  useEffect(() => {
    if (!fades) return;
    const timer = window.setTimeout(() => setNote(null), RESULT_MS);
    return () => window.clearTimeout(timer);
  }, [fades, note, setNote]);
}

type Props = Target & { client: Client; io: ScreenIo };

export function GithubRequests({ client, io, ...target }: Props) {
  const { t } = useI18n();
  const read = useGithubRequests(client, io, target);
  const { action, answer, dismiss } = useAnswer(client, io, target, read.reload);
  const requests = valueOf(read);
  const justSent = useJustSent(requests);
  useFadingNote(action);
  const open = (requests ?? []).filter(isOpen);
  if (open.length === 0 && justSent.length === 0 && action.note === null && action.left === null && action.asked === null) return null;
  const online = io.online();
  const shared = { action, online, answer };
  return (
    <div className="nd-github-requests" data-part="github-requests">
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {open
        .filter(({ state }) => state === "asked")
        .map((request) => (isPublishing(request) ? <PublicationCard key={request.request_id} request={request} {...shared} /> : <GrantCard key={request.request_id} request={request} {...shared} />))}
      {[...open.filter(({ state }) => state !== "asked"), ...justSent].map((request) => {
        const name = rowName(t, request);
        return (
          <section key={request.request_id} className="nd-github-request" data-part="github-result" data-state={request.state} aria-label={name}>
            <RequestFace request={request} {...shared} />{" "}
            {request.state === "failed" ? (
              <Button needsConnection={!online} disabled={action.busy} aria-label={t("local.github.dismissLabel", { name })} onClick={() => dismiss(request)}>
                {t("common.close")}
              </Button>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

/** 見出しの「⋯」の、下のダイアログを開く項目。効いている許可の数を添える */
export function GithubMenuItem({ client, io, onSelect, ...target }: Props & { onSelect: () => void }) {
  const { t } = useI18n();
  const count = (valueOf(useGithubRequests(client, io, target)) ?? []).filter(isGranted).length;
  return (
    <MenuItem icon="key" onSelect={onSelect}>
      {count === 0 ? t("local.github.origin") : t("local.github.menuGranted", { count })}
    </MenuItem>
  );
}

/** 効いている許可と、期限の内の済んだ依頼を見るダイアログ。許可はここで取り消せる */
export function GithubDialog({ client, io, onClose, ...target }: Props & { onClose: () => void }) {
  const { t } = useI18n();
  const read = useGithubRequests(client, io, target);
  const { action, answer } = useAnswer(client, io, target, read.reload);
  const online = io.online();
  const rows = (requests: Request[], emptyKey: MessageKey) =>
    requests.length === 0 ? (
      <p className="nd-note">{t(emptyKey)}</p>
    ) : (
      <ul>
        {requests.map((request) => (
          <Settled key={request.request_id} request={request} action={action} online={online} answer={answer} />
        ))}
      </ul>
    );
  return (
    <>
      <FormDialog open title={t("local.github.origin")} body={t("local.github.dialogNote")} closeLabel={t("common.close")} onClose={onClose}>
        <ActionNotes action={action} online={online} />
        <ReadList read={read} emptyKey="local.github.noRequests">
          {(requests) => (
            <>
              <section data-part="github-granted">
                <h3>{t("local.github.granted")}</h3>
                {rows(requests.filter(isGranted), "local.github.noGranted")}
              </section>
              <section data-part="github-settled">
                <h3>{t("local.github.settled")}</h3>
                {rows(requests.filter((request) => !isGranted(request) && !isOpen(request)), "local.github.noSettled")}
              </section>
            </>
          )}
        </ReadList>
      </FormDialog>
      <AskDialog action={action} />
    </>
  );
}

type CardProps<R> = { request: R; action: SettingsAction; online: boolean; answer: Answer };

function GrantCard({ request, action, online, answer }: CardProps<Request>) {
  const { t } = useI18n();
  const { repository } = request;
  return (
    <section className="nd-github-request" data-part="github-grant" aria-label={t("local.github.grantTitle", { repository })}>
      <h3>{t("local.github.grantTitle", { repository })}</h3>
      <p className="nd-note">{t("local.github.grantNote")}</p>
      <p>
        <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={() => answer(request, "allow", null)}>
          {t("local.github.allow")}
        </Button>{" "}
        <Button needsConnection={!online} disabled={action.busy} onClick={() => answer(request, "deny", null)}>
          {t("local.github.deny")}
        </Button>
      </p>
    </section>
  );
}

function PublicationCard({ request, action, online, answer }: CardProps<Publishing>) {
  const { t } = useI18n();
  const { repository, visibility } = request;
  const [publication, setPublication] = useState(request.publication);
  const [read, setRead] = useState(false);
  // 文を直したら、直した文を読むまで出せない
  const edit = (next: GithubPublication) => {
    setPublication(next);
    setRead(false);
  };
  const blank = publication.body.trim() === "" || (publication.action === "issue" && publication.title.trim() === "");
  const title = t(visibility === "internal" ? "local.github.internalTitle" : "local.github.publicTitle", { repository });
  return (
    <section className="nd-github-request" data-part="github-publication" aria-label={title}>
      <h3>{title}</h3>
      <p className="nd-note">{t(visibility === "internal" ? "local.github.internalNote" : "local.github.publicNote")}</p>
      <p>{publication.action === "issue" ? t("local.github.asIssue") : t("local.github.asComment", { number: publication.number })}</p>
      {publication.action === "issue" ? <TextField label={t("local.github.title")} value={publication.title} saved={request.publication.action === "issue" ? request.publication.title : ""} maxLength={TITLE_MAX} onChange={(title) => edit({ ...publication, title })} /> : null}
      <TextField label={t("local.github.body")} value={publication.body} saved={request.publication.body} maxLength={PUBLICATION_BODY_MAX} multiline onChange={(body) => edit({ ...publication, body })} />
      <label>
        <input type="checkbox" checked={read} onChange={(event) => setRead(event.target.checked)} /> {t("local.github.read")}
      </label>
      <p>
        <Button variant="primary" needsConnection={!online} disabled={action.busy || !read || blank} onClick={() => answer(request, "allow", { visibility, publication })}>
          {t("local.github.publish")}
        </Button>{" "}
        <Button needsConnection={!online} disabled={action.busy} onClick={() => answer(request, "deny", null)}>
          {t("local.github.discard")}
        </Button>
      </p>
    </section>
  );
}

/** 行の名前。同じリポジトリへの文を、Issue の題かコメントの宛先の番号で見分ける */
function rowName(t: ReturnType<typeof useI18n>["t"], { repository, publication }: Request): string {
  if (publication === null) return t("local.github.grantRow", { repository });
  return publication.action === "issue" ? t("local.github.issueRow", { repository, title: publication.title }) : t("local.github.commentRow", { repository, number: publication.number });
}

/** 行の名前の中の宛先を、リンクにする。コメントは番号から宛先を、新しい Issue はまだ番号が無いのでリポジトリの Issue の一覧を開く */
function LinkedName({ name, repository, publication }: { name: string; repository: string; publication: GithubPublication }) {
  const place = publication.action === "comment" ? `#${publication.number}` : repository;
  // 題にも同じ文字があり得る。宛先は題より前にあるので、最初の 1 つだけを替える
  const at = name.indexOf(place);
  return (
    <>
      {name.slice(0, at)}
      {publication.action === "comment" ? (
        <GithubRef repo={repository} number={publication.number} />
      ) : (
        <a className="nd-inline" href={issuesUrl(repository)} target="_blank" rel="noopener noreferrer">
          {repository}
        </a>
      )}
      {name.slice(at + place.length)}
    </>
  );
}

// 1 件の状態・宛先・GitHub のリンク・出せなかった理由と、送る予定だった本文（題は行の名前にある）。許した文は、PC が受け取る前も送信中と見せる。
// 出せたか分からない文には、確かめた後の 2 つの操作を付ける。閉じた後も、ダイアログから答えられる
function RequestFace({ request, action, online, answer }: CardProps<Request>) {
  const { t } = useI18n();
  const { repository, state, url, problem, publication } = request;
  const name = rowName(t, request);
  return (
    <>
      <StatusBadge {...(problem === "unknown" ? UNKNOWN : STATES[state === "allowed" && isPublishing(request) ? "sending" : state])} /> <span className="nd-plain">{publication === null ? name : <LinkedName name={name} repository={repository} publication={publication} />}</span>{" "}
      {url === null ? null : (
        <a href={url} target="_blank" rel="noopener noreferrer">
          {t("local.github.open")}
        </a>
      )}
      {problem === null ? null : (
        <p className="nd-error">
          {t(PROBLEMS[problem])}{" "}
          <a className="nd-inline" href={placeOf(problem, repository, publication)} target="_blank" rel="noopener noreferrer">
            {t("local.github.check")}
          </a>
        </p>
      )}
      {problem === null || publication === null ? null : (
        <div data-part="github-unsent">
          <p className="nd-note">{t("local.github.unsentBody")}</p>
          <FoldedText text={publication.body} limit={BODY_FOLD} variant="plain" />
        </div>
      )}
      {problem !== "unknown" || publication === null ? null : (
        <p>
          <Button needsConnection={!online} disabled={action.busy} aria-label={t("local.github.postedLabel", { name })} onClick={() => answer(request, "posted", null)}>
            {t("local.github.posted")}
          </Button>{" "}
          <Button needsConnection={!online} disabled={action.busy} aria-label={t("local.github.notPostedLabel", { name })} onClick={() => answer(request, "not_posted", null)}>
            {t("local.github.notPosted")}
          </Button>
        </p>
      )}
    </>
  );
}

// ダイアログの 1 件。書き込み先の許可は、許可と取り消しを入れ替えられる。断った文は出し直せない（AI がもう一度頼む）
function Settled({ request, action, online, answer }: CardProps<Request>) {
  const { t } = useI18n();
  const { repository, state } = request;
  const flip = state === "allowed" ? "deny" : "allow";
  return (
    <li data-state={state}>
      <RequestFace request={request} action={action} online={online} answer={answer} />
      {isPublishing(request) ? null : (
        <Button needsConnection={!online} disabled={action.busy} aria-label={t(flip === "deny" ? "local.github.revokeLabel" : "local.github.allowLabel", { repository })} onClick={() => answer(request, flip, null)}>
          {t(flip === "deny" ? "local.github.revoke" : "local.github.allow")}
        </Button>
      )}
    </li>
  );
}
