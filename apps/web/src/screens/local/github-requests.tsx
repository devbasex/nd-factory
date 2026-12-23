import { PUBLICATION_BODY_MAX, type GithubPublication } from "@nd-factory/contracts/rows/local";
import { useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge, type Tone } from "../../ui/status-badge.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { usePollWhile } from "../shared/poll.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "../shared/read.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// ミッションのセッションが GitHub へ書く前の、本人への依頼のカード（docs/nd-factory/mission-work.md の「読み書きの範囲と守り」、I39・I45）。
// 書き込み先の許可は後から取り消せるので、確認のダイアログを挟まない。公開と internal のリポジトリへ出す文は、本人が読んだ印を付けた文だけを送る

type Request = ListRow<"github_requests.list">;
type Publishing = Request & { publication: GithubPublication };
type Decision = "allow" | "deny" | "posted" | "not_posted";
type Answer = (request: Request, decision: Decision, read: { visibility: Request["visibility"]; publication: GithubPublication } | null) => void;

/** 依頼と、出した結果を読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;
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

/** 出たかを確かめる先。Issue なら題で絞った一覧、コメントなら宛先 */
function placeOf(repository: string, publication: GithubPublication): string {
  const issues = `https://github.com/${repository}/issues`;
  if (publication.action === "comment") return `${issues}/${publication.number}`;
  return `${issues}?${new URLSearchParams({ q: `is:issue in:title "${publication.title.replaceAll('"', " ").slice(0, SEARCH_MAX)}"` })}`;
}

const isPublishing = (request: Request): request is Publishing => request.publication !== null;

type Props = { client: RouteClient<"R17">; io: ScreenIo; machineId: string; sessionId: string; returnTo: string };

export function GithubRequests({ client, io, machineId, sessionId, returnTo }: Props) {
  const { t } = useI18n();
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
  usePollWhile(read.reload, true, POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "local.github.failed", reload: read.reload });
  const requests = read.kind === "rows" || read.kind === "empty" ? read.value : [];
  const answer: Answer = (request, decision, seen) =>
    action.run(
      "github_requests.answer",
      { request_id: request.request_id, decision, read: seen },
      { ids: { machine_id: machineId, session_id: sessionId } },
      decision !== "allow" ? DONE_NOTES[decision] : seen === null ? "local.github.allowedNote" : "local.github.publishNote",
    );
  if (requests.length === 0) return null;
  const online = io.online();
  const asked = requests.filter((request) => request.state === "asked");
  const settled = requests.filter((request) => request.state !== "asked");
  const shared = { action, online, answer };
  return (
    <div className="nd-github-requests" data-part="github-requests">
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {asked.map((request) => (isPublishing(request) ? <PublicationCard key={request.request_id} request={request} {...shared} /> : <GrantCard key={request.request_id} request={request} {...shared} />))}
      {settled.length === 0 ? null : (
        <details className="nd-github-request" data-part="github-settled" open={settled.some((request) => request.problem === "unknown")}>
          <summary>{t("local.github.settled", { count: settled.length })}</summary>
          <ul>
            {settled.map((request) => (
              <Settled key={request.request_id} request={request} {...shared} />
            ))}
          </ul>
        </details>
      )}
    </div>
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

// 答えた後の 1 件。書き込み先の許可は、許可と取り消しを入れ替えられる。断った文は出し直せない（AI がもう一度頼む）
function Settled({ request, action, online, answer }: CardProps<Request>) {
  const { t } = useI18n();
  const { repository, state, url, problem, publication } = request;
  const name = publication === null ? t("local.github.grantRow", { repository }) : publication.action === "issue" ? t("local.github.issueRow", { repository, title: publication.title }) : t("local.github.commentRow", { repository, number: publication.number });
  const flip = state === "allowed" ? "deny" : "allow";
  return (
    <li data-state={state}>
      <StatusBadge {...(problem === "unknown" ? UNKNOWN : STATES[state])} /> <span className="nd-plain">{name}</span>{" "}
      {url === null ? null : (
        <a href={url} target="_blank" rel="noopener noreferrer">
          {t("local.github.open")}
        </a>
      )}
      {publication === null ? (
        <Button needsConnection={!online} disabled={action.busy} aria-label={t(flip === "deny" ? "local.github.revokeLabel" : "local.github.allowLabel", { repository })} onClick={() => answer(request, flip, null)}>
          {t(flip === "deny" ? "local.github.revoke" : "local.github.allow")}
        </Button>
      ) : null}
      {problem === null ? null : <p className="nd-error">{t(PROBLEMS[problem])}</p>}
      {problem !== "unknown" || publication === null ? null : (
        <p>
          <a href={placeOf(repository, publication)} target="_blank" rel="noopener noreferrer">
            {t("local.github.check")}
          </a>{" "}
          <Button needsConnection={!online} disabled={action.busy} aria-label={t("local.github.postedLabel", { name })} onClick={() => answer(request, "posted", null)}>
            {t("local.github.posted")}
          </Button>{" "}
          <Button needsConnection={!online} disabled={action.busy} aria-label={t("local.github.notPostedLabel", { name })} onClick={() => answer(request, "not_posted", null)}>
            {t("local.github.notPosted")}
          </Button>
        </p>
      )}
    </li>
  );
}
