import { NO_ASSIGNEE } from "@nd-factory/contracts/values";
import { useEffect, useId, useState } from "react";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import type { ContainerRow, LocalClient } from "./local-session-types.ts";

// 任せる 1 件の選び方（docs/nd-factory/first-guide.md の「1 件の選び方」）。押すと頼む文を入力欄に入れるだけで、送るのは本人である

type Candidate = ListRow<"issue_candidates.list">;
type Pick = { readonly issue: Candidate; readonly mine: boolean | null };

const SHOWN_MAX = 3;

async function readCandidates(client: LocalClient, container: ContainerRow, assignee: string | undefined): Promise<readonly Candidate[]> {
  const item = { project_id: container.project_id, repository: container.repository, limit: SHOWN_MAX, ...(assignee === undefined ? {} : { assignee }) };
  const reply = await client.call("issue_candidates.list", [item as never]);
  const first = reply.kind === "response" && reply.result.ok ? (reply.result.results[0] as { ok: boolean; items?: readonly Candidate[] } | undefined) : undefined;
  if (first?.ok !== true) throw new Error("read");
  return first.items ?? [];
}

/** 本人が担当のもの、担当者のいないものの順。本人の GitHub の名前が分からなければ、担当者で分けない */
async function readPicks(client: LocalClient, container: ContainerRow): Promise<readonly Pick[]> {
  const login = container.repository_facts?.github_login;
  if (login === undefined) return (await readCandidates(client, container, undefined)).slice(0, SHOWN_MAX).map((issue) => ({ issue, mine: null }));
  const [mine, unassigned] = await Promise.all([readCandidates(client, container, login), readCandidates(client, container, NO_ASSIGNEE)]);
  return [...mine.map((issue) => ({ issue, mine: true })), ...unassigned.map((issue) => ({ issue, mine: false }))].slice(0, SHOWN_MAX);
}

/** 開いている Issue を読む。undefined は読んでいる途中、null は読めなかった */
function usePicks(client: LocalClient, container: ContainerRow) {
  const [picks, setPicks] = useState<readonly Pick[] | null>();
  const [turn, setTurn] = useState(0);
  const { project_id, repository } = container;
  const login = container.repository_facts?.github_login;
  useEffect(() => {
    let alive = true;
    const settle = (next: readonly Pick[] | null) => {
      if (alive) setPicks(next);
    };
    readPicks(client, container).then(settle, () => settle(null));
    return () => {
      alive = false;
    };
    // コンテナの行は届くたびに作り直されるので、読む先が変わったときだけ読む
  }, [client, project_id, repository, login, turn]);
  const retry = () => {
    setPicks(undefined);
    setTurn((last) => last + 1);
  };
  return { picks, retry };
}

/** 直したいことを自分で書く欄 */
function OwnTask({ disabled, onFill }: { disabled: boolean; onFill: (text: string) => void }) {
  const { t } = useI18n();
  const field = useId();
  const [text, setText] = useState("");
  const wanted = text.trim();
  return (
    <form
      data-part="own-task"
      onSubmit={(event) => {
        event.preventDefault();
        if (wanted !== "") onFill(t("local.guide.task.ownPrompt", { text: wanted }));
      }}
    >
      <label htmlFor={field}>{t("local.guide.task.ownLabel")}</label>
      <input id={field} type="text" value={text} onChange={(event) => setText(event.currentTarget.value)} />
      <Button type="submit" disabled={disabled || wanted === ""}>
        {t("local.guide.task.ownFill")}
      </Button>
    </form>
  );
}

type TaskChoiceProps = { client: LocalClient; container: ContainerRow; disabled: boolean; onFill: (text: string) => void };

export function TaskChoice({ client, container, disabled, onFill }: TaskChoiceProps) {
  const { t } = useI18n();
  const { picks, retry } = usePicks(client, container);
  const [writing, setWriting] = useState(false);
  const isEmpty = picks?.length === 0;
  return (
    <div data-part="task-choice">
      <p>{t("local.guide.task.lead")}</p>
      {picks === undefined ? <WorkingNote label={t("local.guide.task.reading")} /> : null}
      {picks === null ? (
        <p>
          {t("local.guide.task.unread")} <Button onClick={retry}>{t("local.guide.reread")}</Button>
        </p>
      ) : null}
      {isEmpty ? <p>{t("local.guide.task.none")}</p> : null}
      {picks == null || isEmpty ? null : (
        <>
          <div className="nd-starts">
            {picks.map(({ issue, mine }) => (
              <button key={issue.issue} type="button" className="nd-start" data-issue={issue.number} disabled={disabled} onClick={() => onFill(t("local.guide.task.prompt", { n: String(issue.number) }))}>
                <b>
                  #{issue.number} {issue.title}
                </b>
                {mine === null ? null : <small>{t(mine ? "local.guide.task.mine" : "local.guide.task.unassigned")}</small>}
              </button>
            ))}
          </div>
          <p className="nd-note">{t("local.guide.task.fills")}</p>
          <p>
            <Button disabled={disabled} onClick={() => onFill(t("local.guide.task.helpPrompt"))}>
              {t("local.guide.task.help")}
            </Button>{" "}
            {writing ? null : <Button onClick={() => setWriting(true)}>{t("local.guide.task.own")}</Button>}
          </p>
        </>
      )}
      {writing || isEmpty || picks === null ? <OwnTask disabled={disabled} onFill={onFill} /> : null}
    </div>
  );
}
