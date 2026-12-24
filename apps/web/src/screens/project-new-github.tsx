import { useEffect, useRef, useState } from "react";
import { saveGithubFlow, takeGithubReturn } from "../app/github-flow.ts";
import type { ListRow, OpNamed, RouteClient, ScreenIo } from "../app/operations.ts";
import type { MessageKey } from "../i18n/translate.ts";
import type { StatusBadgeProps } from "../ui/status-badge.tsx";
import { useI18n } from "../i18n/context.ts";
import { Button } from "../ui/button.tsx";
import { useCancel } from "./settings/settings-pane.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { type DoneNote, type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import type { ReadSpec } from "./shared/read.ts";
import { ActionNotes, AskDialog, KeptNote } from "./shared/settings-parts.tsx";
import type { ResultOf } from "@nd-factory/contracts/operation";

// 設定の「チーム」（R9）の GitHub との接続の項目の、GitHub App の導入を結ぶ欄。始めると GitHub へ移り、戻ると本人の読めるリポジトリを確かめて、
// チームに許すものを選んでから結ぶ。GitHub で「選んだリポジトリだけ」を許して戻り、ほかのチームと結んだものが無ければ、選ばずにそのまま結ぶ
// （fewer-actions.md の T2）。始める・確かめる・結ぶはどれも、つながってから押す操作。
// 照合できない間の印で止めた押下は確認のダイアログを通して送り、結果の分からない件は確かめ直す操作を出す

type Installation = ListRow<"github_installations.list">;

/** 導入の状態の印と文言。GitHub との接続の項目とプロジェクトを作る欄が使う */
export const INSTALLATION_STATES: Record<Installation["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  active: { tone: "done", key: "screens.projectNew.installationStates.active" },
  suspended: { tone: "stopped", key: "screens.projectNew.installationStates.suspended" },
};

/** 使える導入の対象のリポジトリ */
/** チームの GitHub の連携の一覧を読む（プロジェクトの作成・チーム・プロジェクトの設定のページ） */
export const installationsSpec = <R extends "R9" | "R27" | "R28">(teamId: string, returnTo: string): ReadSpec<R, Installation[]> => ({
  // どのルートもこの操作を持つが、型の引数のままでは絞れない
  reads: [{ op: "github_installations.list" as Parameters<RouteClient<R>["call"]>[0], item: { team_id: teamId }, pages: "all" }],
  offline: "unreadable",
  returnTo,
  select: (parts) => (parts["github_installations.list"] ?? []) as Installation[],
});

export const availableRepositories = (installations: readonly Installation[]): string[] => [...new Set(installations.filter((i) => i.state === "active").flatMap((i) => i.repositories))];

type Verified = Extract<ResultOf<OpNamed<"github_installations.verify">>, { ok: true }>["item"];
type Candidate = Verified["installations"][number];
type CandidateRepository = Candidate["repositories"][number];

// 初めのチェック。もう結んだ導入は今の結びで許したものだけ、初めて結ぶ導入はすべてを選んで出す
const initiallyChosen = (candidate: Candidate, repo: CandidateRepository): boolean => !candidate.linked || repo.linked;

/**
 * 戻ったときに、選ぶ欄を出さずにそのまま結ぶ導入。導入が 1 つで、ほかのチームと結んだリポジトリが無く、GitHub で選んだリポジトリだけを許したとき
 * （single なら、すべてを許したときも）。結ぶのは、GitHub で許したリポジトリのすべて。当たらなければ null で、選ぶ欄を出す
 * @internal
 */
export function autoLinked(found: Pick<Verified, "installations">, single: boolean): Candidate | null {
  const only = found.installations.length === 1 ? found.installations[0] : undefined;
  if (only === undefined || only.repositories.length === 0 || only.repositories.some((repo) => repo.elsewhere)) return null;
  return only.selection === "selected" || single ? only : null;
}

// 結びから外すと使えなくなるもの（「リポジトリ: プロジェクト（使い方）」の並び）
const lostUses = (candidate: Candidate, chosen: (repo: CandidateRepository) => boolean): { repository: string; project: string; as: CandidateRepository["uses"][number]["as"] }[] =>
  candidate.repositories.filter((r) => r.linked && !chosen(r)).flatMap((r) => r.uses.map((use) => ({ repository: r.name, ...use })));

// App を新しく入れる入口と、もう入っている App を結ぶ入口（GitHub は、入っている App の導入の画面からは戻さない）
const ENTRIES = [
  { url: "install_url", label: "screens.projectNew.github.install" },
  { url: "authorize_url", label: "screens.projectNew.github.connect" },
] as const;

export type GithubConnectProps = {
  client: RouteClient<"R9">;
  io: ScreenIo;
  teamId: string;
  returnTo: string;
  ready: boolean;
  onLinked: () => void;
  // GitHub から戻る先のパス。無ければ設定の「チーム」の GitHub との接続の項目。セットアップ（R18）と、会話の設定の案のカード（R17）は自分へ戻す
  back?: string;
  // 戻ったときに確かめた導入が 1 つなら、GitHub ですべてを許していても、選ぶ欄を出さずに結ぶ（セットアップ）
  linkSingle?: boolean;
};

export function GithubConnect({ client, io, teamId, returnTo, ready, onLinked, back, linkSingle = false }: GithubConnectProps) {
  const { t } = useI18n();
  const online = io.online();
  const [verified, setVerified] = useState<Verified | null>(null);
  // 初めのチェックから変えたリポジトリの ID。ID は GitHub の全体で重ならない
  const [toggled, setToggled] = useState<ReadonlySet<number>>(new Set());
  // キャンセルで残した選び。知らせの「入力に戻る」で開き直す。ページの状態にだけ持つ
  const [kept, setKept] = useState<{ verified: Verified; toggled: ReadonlySet<number> } | null>(null);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.projectNew.github.failed" });
  // 戻りの認可コードは 1 度しか使えないので、確かめた結果も失わない
  useUnsaved(verified !== null);
  const ids = { ids: { team_id: teamId } };
  // 最後に押した操作の文言と後の処理。結果の分からない件を確かめ直して確定したら、同じに当てる
  const pressed = useRef<{ done: DoneNote; onConfirmed: (item: Record<string, unknown>) => void } | null>(null);
  const run: SettingsAction["run"] = (op, values, ctx, done, onConfirmed = () => undefined) => {
    pressed.current = { done, onConfirmed };
    action.run(op, values, ctx, done, onConfirmed);
  };
  const recheck = () => (pressed.current === null ? action.recheck() : action.recheckAs(pressed.current.done, pressed.current.onConfirmed));

  const start = (entry: (typeof ENTRIES)[number]["url"]) =>
    run("github_installations.start", {}, ids, "screens.projectNew.github.leaving", (item) => {
      const { state, [entry]: url } = item;
      if (typeof state !== "string" || typeof url !== "string") return;
      saveGithubFlow(window.sessionStorage, teamId, state, back);
      window.location.assign(url);
    });

  const receive = () => {
    const returned = takeGithubReturn(window.sessionStorage, teamId);
    if (returned === null) return;
    if ("refused" in returned) {
      action.setNote({ key: `screens.projectNew.github.${returned.refused}`, alert: true });
      return;
    }
    const { state, code, installationId } = returned;
    const values = { state, code, ...(installationId === undefined ? {} : { installation_id: installationId }) };
    run("github_installations.verify", values, ids, "screens.projectNew.github.choose", (item) => {
      const found = item as Verified;
      const auto = autoLinked(found, linkSingle);
      if (auto !== null) send(found.state, auto, auto.repositories);
      else setVerified(found);
    });
  };
  // 戻りの受け取りは、フロントの送信の口がそろった後の 1 度だけ（認可コードは送り直せない）
  const received = useRef(false);
  useEffect(() => {
    if (!ready || received.current) return;
    received.current = true;
    receive();
  });

  const chosenIn = (candidate: Candidate) => (repo: CandidateRepository) => initiallyChosen(candidate, repo) !== toggled.has(repo.repository_id);
  const send = (state: string | undefined, candidate: Candidate, chosen = candidate.repositories.filter(chosenIn(candidate))) => {
    const values = { state, installation_id: candidate.installation_id, repository_ids: chosen.map((r) => r.repository_id) };
    run("github_installations.link", values, ids, "screens.projectNew.github.linked", () => {
      setVerified(null);
      setToggled(new Set());
      onLinked();
    });
  };
  // 使っているリポジトリを外すときに使えなくなるものは、押す前にボタンの上へ並べてあるので、確かめずに送る（戻すには、もう一度チェックして結ぶ）
  const link = (candidate: Candidate) => send(verified?.state, candidate);
  const toggle = (id: number) => setToggled((before) => new Set(before.has(id) ? [...before].filter((other) => other !== id) : [...before, id]));

  // 選ぶのをやめて、始めるボタンへ戻る。GitHub の側のインストールは残る。選びは残し、「入力に戻る」で開き直せる
  const entries = useRef<HTMLParagraphElement>(null);
  const cancelled = useRef(false);
  const cancel = useCancel({
    busy: action.busy,
    onCancel: () => {
      cancelled.current = true;
      if (verified !== null) setKept({ verified, toggled });
      setVerified(null);
      setToggled(new Set());
      action.setNote(null);
    },
  });
  const restore = () => {
    if (kept === null) return;
    setVerified(kept.verified);
    setToggled(kept.toggled);
    setKept(null);
  };
  useEffect(() => {
    if (verified !== null || !cancelled.current) return;
    cancelled.current = false;
    entries.current?.querySelector("button")?.focus();
  }, [verified]);

  return (
    <section aria-label={t("screens.projectNew.github.title")} data-section="github">
      <h2>{t("screens.projectNew.github.title")}</h2>
      <ActionNotes action={{ ...action, recheck }} online={online} part="github-note" />
      {verified === null ? (
        <>
          {kept === null ? null : <KeptNote onRestore={restore} />}
          <p>{t("screens.projectNew.github.lead")}</p>
          <p ref={entries}>
            {ENTRIES.map(({ url, label }) => (
              <Button key={url} needsConnection={!online} disabled={action.busy} onClick={() => {
                  setKept(null);
                  start(url);
                }}>
                {t(label)}
              </Button>
            ))}
          </p>
        </>
      ) : (
        <div ref={cancel.box}>
          {verified.installations.map((candidate) => (
            <fieldset key={candidate.installation_id} className="nd-choices" data-link-installation={candidate.account}>
              <legend>{t("screens.projectNew.github.allow", { account: candidate.account })}</legend>
              {candidate.repositories.map((repo) => (
                <label key={repo.repository_id}>
                  <input type="checkbox" name="allowed_repositories" value={repo.name} checked={chosenIn(candidate)(repo)} onChange={() => toggle(repo.repository_id)} />
                  <span>{repo.name}</span>
                  {/* 結んだ導入のうち今の結びで許していないもの（結んだ後に GitHub で増えたものを含む）。オフで出すので、気付けるように印を付ける */}
                  {candidate.linked && !repo.linked ? (
                    <span className="nd-note" data-part="unlinked">
                      {t("screens.projectNew.github.unlinked")}
                    </span>
                  ) : null}
                </label>
              ))}
              <LostUses candidate={candidate} chosen={chosenIn(candidate)} />
              <Button
                variant="primary"
                needsConnection={!online}
                disabled={action.busy || !candidate.repositories.some(chosenIn(candidate))}
                onClick={() => link(candidate)}
              >
                {t("screens.projectNew.github.link")}
              </Button>
            </fieldset>
          ))}
          <div className="nd-pane-actions">
            <Button disabled={action.busy} onClick={cancel.request}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      )}
      <AskDialog action={action} />
    </section>
  );
}

// 外すと使えなくなるもの。結ぶボタンの上に、押す前に読めるように並べる（fewer-actions.md の確認の一覧の 6）
function LostUses({ candidate, chosen }: { candidate: Candidate; chosen: (repo: CandidateRepository) => boolean }) {
  const { t } = useI18n();
  const lost = lostUses(candidate, chosen);
  if (lost.length === 0) return null;
  return (
    <div className="nd-note" role="note" data-part="losing">
      <p>{t("screens.projectNew.github.losing.body")}</p>
      <ul>
        {lost.map((use) => (
          <li key={`${use.repository}/${use.project}/${use.as}`}>{t(`screens.projectNew.github.losing.${use.as}`, { repository: use.repository, project: use.project })}</li>
        ))}
      </ul>
    </div>
  );
}
