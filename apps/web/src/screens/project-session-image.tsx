import { SESSION_DOCKERFILE_PATH, type SessionDockerfileViolation, sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import { useEffect, useMemo, useState } from "react";
import { provideNodeBuffer } from "../app/node-buffer.ts";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { Button } from "../ui/button.tsx";
import { GuideText } from "../ui/guide-text.tsx";
import { TextField } from "../ui/text-field.tsx";
import { PullBadge, PullLink, PullProblem } from "./ndf-settings-edit.tsx";
import { type Changes, type Pull, pullStatusOf } from "./ndf-settings-view.ts";
import { digestOf } from "./shared/digest.ts";
import { usePollWhile } from "./shared/poll.ts";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { isThemeTalk } from "./shared/theme-talk.ts";

// プロジェクトの設定の「セッションのイメージ」（docs/nd-factory/detail/project-images.md の「編集のしかた」）。主リポジトリの .ndf/session.Dockerfile を、
// ndf設定のリポジトリの変更と同じ経路（ndf_setting_pulls.create）で Pull Request にする。Pull Request は、持ち主の主リポジトリのセッションがある PC が作る。
// 保存の前に、nd ランタイムが組み立ての前に打つものと同じ守りの検査を掛ける。戻せる操作なので、確かめのモーダルは出さない

type Container = ListRow<"session_containers.list">;
type Target = { readonly projectId: string; readonly repository: string };

const WAIT_RELOAD_MS = 3_000;

/** Pull Request を作る PC とセッション。持ち主の、主リポジトリのテーマの相談でないセッションのうち、最も新しく動いたもの */
function sessionFor(containers: readonly Container[], { projectId, repository }: Target): Container | null {
  const usable = containers.filter((c) => c.project_id === projectId && !isThemeTalk(c) && c.state !== "deleting" && c.repository.toLowerCase() === repository.toLowerCase());
  return [...usable].sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))[0] ?? null;
}

/** このリポジトリの Dockerfile を変えた、最後の変更。取り下げたものは除く（一覧は新しい順） */
const latestDockerfilePull = (changes: Changes, repository: string): Pull | undefined => changes.pulls.find((p) => p.dockerfile !== undefined && p.state !== "withdrawn" && p.repository.toLowerCase() === repository.toLowerCase());

type Shared = {
  client: RouteClient<"R28">;
  io: ScreenIo;
  returnTo: string;
  // 最後の Pull Request を項目の行へ返す。無ければ "none"、読めていないか、作れるセッションが無くて分からなければ null
  onPull: (pull: Pull | "none" | null) => void;
};

export function SessionImageSection({ projectId, repository, client, io, returnTo, onPull }: Target & Shared) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R28", Container[]> => ({
      reads: [{ op: "session_containers.list", item: {} }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["session_containers.list"] ?? []) as Container[],
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const containers = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const container = containers === null ? null : sessionFor(containers, { projectId, repository });
  return (
    <section aria-label={t("screens.projectSettings.sessionImage.title")} data-section="session-image">
      <p className="nd-note">{t("screens.projectSettings.sessionImage.lead", { repository, path: SESSION_DOCKERFILE_PATH })}</p>
      {containers === null ? null : container === null ? (
        <p className="nd-note" data-part="session-image-no-session">
          <GuideText text={t("screens.projectSettings.sessionImage.noSession", { repository })} />
        </p>
      ) : (
        <DockerfileEditor key={`${container.machine_id}/${container.session_id}`} projectId={projectId} container={container} client={client} io={io} returnTo={returnTo} onPull={onPull} />
      )}
    </section>
  );
}

function DockerfileEditor({ projectId, container, client, io, returnTo, onPull }: Shared & { projectId: string; container: Container }) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R28", Changes | null> => ({
      reads: [{ op: "ndf_setting_changes.get", item: { machine_id: container.machine_id } }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["ndf_setting_changes.get"] ?? null) as Changes | null,
    }),
    [container.machine_id, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const { reload } = read;
  const changes = read.kind === "rows" ? read.value : null;
  const latest = changes === null ? undefined : latestDockerfilePull(changes, container.repository);
  const shown = changes === null ? null : (latest ?? "none");
  useEffect(() => {
    onPull(shown);
    return () => onPull(null);
  }, [shown, onPull]);
  usePollWhile(reload, latest !== undefined && pullStatusOf(latest) === "waiting" && io.online(), WAIT_RELOAD_MS, io);
  const action = useSettingsAction(client, io, { returnTo, routeProjectId: projectId, failed: "screens.projectSettings.states.failed", reload });
  const [text, setText] = useState("");
  // 最後に受け付けられた中身。同じなら書きかけに数えない
  const [sent, setSent] = useState("");
  // 編集のもとにした宛て先の中身の要約値。無いと見ていたか、まだ読んでいなければ null
  const [expected, setExpected] = useState<string | null>(null);
  const [violations, setViolations] = useState<readonly SessionDockerfileViolation[]>([]);
  const online = io.online();

  const startFrom = async (current: string | null) => {
    setText(current ?? "");
    setExpected(current === null ? null : await digestOf(current));
    setViolations([]);
  };
  const create = () => {
    const content = text.trim() === "" ? null : text;
    provideNodeBuffer();
    const found = content === null ? [] : sessionDockerfileViolations(content);
    setViolations(found);
    if (found.length > 0) return;
    action.run("ndf_setting_pulls.create", { changes: [], dockerfile: { content, expected } }, { ids: { project_id: projectId, machine_id: container.machine_id, place: container.session_id } }, "settings.ndf.repo.created", () => setSent(text));
  };
  const conflict = latest?.state === "conflict" ? latest.dockerfile_conflict : undefined;

  return (
    <div data-part="session-image-editor">
      <ActionNotes action={action} online={online} />
      {latest === undefined ? null : (
        <div data-part="session-image-pull">
          <p>
            <PullBadge pull={latest} /> <PullLink pull={latest} />
          </p>
          <PullProblem pull={latest} machineId={container.machine_id} />
        </div>
      )}
      {conflict === undefined ? null : (
        <div data-part="session-image-conflict">
          <p>{t(conflict.current === null ? "screens.projectSettings.sessionImage.conflictNone" : "screens.projectSettings.sessionImage.conflict")}</p>
          {conflict.current === null ? null : <pre className="nd-note">{conflict.current}</pre>}
          <p>
            <Button onClick={() => void startFrom(conflict.current)}>{t("screens.projectSettings.sessionImage.startFrom")}</Button>
          </p>
        </div>
      )}
      <TextField label={t("screens.projectSettings.sessionImage.field", { path: SESSION_DOCKERFILE_PATH })} value={text} onChange={setText} multiline saved={sent} />
      {violations.length === 0 ? null : (
        <ul className="nd-error" role="alert" data-part="session-image-violations">
          {violations.map(({ rule, line }) => (
            <li key={`${rule}:${line}`}>{t("screens.projectSettings.sessionImage.violation", { line, rule: t(`screens.projectSettings.sessionImage.rules.${rule}`) })}</li>
          ))}
        </ul>
      )}
      <p className="nd-note">{t(expected === null ? "screens.projectSettings.sessionImage.blankNote" : "screens.projectSettings.sessionImage.removeNote")}</p>
      <p>
        <Button variant="primary" needsConnection={!online} disabled={action.busy || (text.trim() === "" && expected === null)} onClick={create}>
          {t("settings.ndf.repo.create")}
        </Button>
      </p>
      <AskDialog action={action} />
    </div>
  );
}
