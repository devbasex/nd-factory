import { type Ref, useEffect, useRef, useState } from "react";
import { hasGithubReturn, saveGithubFlow, takeGithubReturn } from "../app/github-flow.ts";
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

// リポジトリの名前（owner/name の name）が合うか。GitHub の名前は大文字と小文字を区別しない
const isNamed = (repo: CandidateRepository, name: string | null | undefined): boolean => repo.name.slice(repo.name.indexOf("/") + 1).toLowerCase() === name?.toLowerCase();

// 初めのチェック。今の結びで許したものと、GitHub で作成したもの（ndf-home の設定から来たとき）だけを選んで出す
const initiallyChosen = (repo: CandidateRepository, wanted: string | null | undefined): boolean => repo.linked || isNamed(repo, wanted);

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

// 作成したリポジトリだけを足して、そのまま結ぶ導入。そのリポジトリが 1 つに決まり、ほかのチームと結んでいないとき
const homeLinked = (found: Verified, wanted: string | null): Candidate | null => {
  const having = found.installations.filter((i) => i.repositories.some((repo) => isNamed(repo, wanted)));
  return having.length === 1 && !having[0]!.repositories.some((repo) => isNamed(repo, wanted) && repo.elsewhere) ? having[0]! : null;
};

// 結びから外すと使えなくなるもの（「リポジトリ: プロジェクト（使い方）」の並び）
const lostUses = (candidate: Candidate, chosen: (repo: CandidateRepository) => boolean): { repository: string; project: string; as: CandidateRepository["uses"][number]["as"] }[] =>
  candidate.repositories.filter((r) => r.linked && !chosen(r)).flatMap((r) => r.uses.map((use) => ({ repository: r.name, ...use })));

// App を新しく入れる入口と、もう入っている App を結ぶ入口（GitHub は、入っている App の導入の画面からは戻さない）
const ENTRIES = [
  { url: "install_url", label: "screens.projectNew.github.install" },
  { url: "authorize_url", label: "screens.projectNew.github.connect" },
] as const;

// ndf-home の設定の中で結ぶ形。入口を 1 つにし、GitHub を別のウィンドウで開く
type HomeConnect = {
  label: MessageKey;
  // GitHub で作成したリポジトリの名前。まだ作成していなければ null
  wanted: string | null;
};

export type GithubConnectProps = {
  client: RouteClient<"R9">;
  io: ScreenIo;
  teamId: string;
  returnTo: string;
  ready: boolean;
  // 渡すのは、今回新しく結んだリポジトリの名前
  onLinked: (added: string[]) => void;
  // GitHub から戻る先のパス。無ければ設定の「チーム」の GitHub との接続の項目。セットアップ（R18）と、会話の設定の案のカード（R17）は自分へ戻す
  back?: string;
  // 戻ったときに確かめた導入が 1 つなら、GitHub ですべてを許していても、選ぶ欄を出さずに結ぶ（セットアップ）
  linkSingle?: boolean;
  home?: HomeConnect;
};

// 送る操作と、結果の分からない件の確かめ直し。最後に押した操作の文言と後の処理を覚え、確かめ直して確定したら同じに当てる
function usePressed(action: SettingsAction): Pick<SettingsAction, "run" | "recheck"> {
  const pressed = useRef<{ done: DoneNote; onConfirmed: (item: Record<string, unknown>) => void } | null>(null);
  return {
    run: (op, values, ctx, done, onConfirmed = () => undefined) => {
      pressed.current = { done, onConfirmed };
      action.run(op, values, ctx, done, onConfirmed);
    },
    recheck: () => (pressed.current === null ? action.recheck() : action.recheckAs(pressed.current.done, pressed.current.onConfirmed)),
  };
}

// 確かめた導入から、チームに許すリポジトリを選ぶ間の状態。verified が null なら、選ぶ欄を閉じている
function useRepositoryChoice(wanted: string | null | undefined) {
  const [verified, setVerified] = useState<Verified | null>(null);
  // 初めのチェックから変えたリポジトリの ID。ID は GitHub の全体で重ならない
  const [toggled, setToggled] = useState<ReadonlySet<number>>(new Set());
  // キャンセルで残した選び。知らせの「入力に戻る」で開き直す。ページの状態にだけ持つ
  const [kept, setKept] = useState<{ verified: Verified; toggled: ReadonlySet<number> } | null>(null);
  // 戻りの認可コードは 1 度しか使えないので、確かめた結果も失わない
  useUnsaved(verified !== null);
  const close = () => {
    setVerified(null);
    setToggled(new Set());
  };
  return {
    verified,
    kept,
    open: setVerified,
    close,
    cancel: () => {
      if (verified !== null) setKept({ verified, toggled });
      close();
    },
    restore: () => {
      if (kept === null) return;
      setVerified(kept.verified);
      setToggled(kept.toggled);
      setKept(null);
    },
    forget: () => setKept(null),
    isChosen: (repo: CandidateRepository) => initiallyChosen(repo, wanted) !== toggled.has(repo.repository_id),
    toggle: (id: number) => setToggled((before) => new Set(before.has(id) ? [...before].filter((other) => other !== id) : [...before, id])),
  };
}
type RepositoryChoice = ReturnType<typeof useRepositoryChoice>;

type Linking = Pick<GithubConnectProps, "teamId" | "onLinked" | "home"> & { linkSingle: boolean; run: SettingsAction["run"]; setNote: SettingsAction["setNote"]; choice: RepositoryChoice };

// 導入のうち、選んだリポジトリを結ぶ
function sendLink({ teamId, onLinked, home, run, choice }: Linking, state: string | undefined, candidate: Candidate, chosen = candidate.repositories.filter(choice.isChosen)): void {
  const values = { state, installation_id: candidate.installation_id, repository_ids: chosen.map((r) => r.repository_id) };
  run("github_installations.link", values, { ids: { team_id: teamId } }, "screens.projectNew.github.linked", () => {
    choice.close();
    onLinked(chosen.filter((r) => !r.linked || isNamed(r, home?.wanted)).map((r) => r.name));
  });
}

// 確かめた導入を、そのまま結ぶか、選ぶ欄に出す
function takeVerified(linking: Linking, found: Verified): void {
  const { home, linkSingle, setNote, choice } = linking;
  if (home === undefined) {
    const auto = autoLinked(found, linkSingle);
    if (auto !== null) sendLink(linking, found.state, auto, auto.repositories);
    else choice.open(found);
    return;
  }
  const { wanted } = home;
  const only = homeLinked(found, wanted);
  if (only !== null) {
    sendLink(linking, found.state, only);
    return;
  }
  // GitHub で許していないか、名前を変えて作成した。読めるものから選べるように出す
  if (wanted !== null && !found.installations.some((i) => i.repositories.some((repo) => isNamed(repo, wanted)))) setNote({ key: "screens.work.home.notAllowed", alert: false, params: { name: wanted } });
  choice.open(found);
}

// GitHub からの戻りがあれば受け取り、本人の読めるリポジトリを確かめる
function receiveReturn(linking: Linking): void {
  const { teamId, run, setNote } = linking;
  const returned = takeGithubReturn(window.sessionStorage, teamId);
  if (returned === null) return;
  if ("refused" in returned) {
    setNote({ key: `screens.projectNew.github.${returned.refused}`, alert: true });
    return;
  }
  const { state, code, installationId } = returned;
  const values = { state, code, ...(installationId === undefined ? {} : { installation_id: installationId }) };
  run("github_installations.verify", values, { ids: { team_id: teamId } }, "screens.projectNew.github.choose", (item) => takeVerified(linking, item as Verified));
}

type Leaving = Pick<GithubConnectProps, "teamId" | "back"> & { wanted: string | null | undefined; run: SettingsAction["run"]; busy: boolean; receive: () => void };

// GitHub へ移る操作。start は同じタブで、startAway は別のウィンドウで移る。別のウィンドウなら、元のタブに戻ったときに続ける
function useGithubLeave({ teamId, back, wanted, run, busy, receive }: Leaving) {
  // 開いたまま行き先を待つウィンドウと、元のタブに戻ったときに移る認可の URL
  const opened = useRef<Window | null>(null);
  const returning = useRef<string | null>(null);
  const start = (entry: (typeof ENTRIES)[number]["url"]) =>
    run("github_installations.start", {}, { ids: { team_id: teamId } }, "screens.projectNew.github.leaving", (item) => {
      const { state, [entry]: url } = item;
      if (typeof state !== "string" || typeof url !== "string") return;
      saveGithubFlow(window.sessionStorage, teamId, state, back, wanted);
      const away = opened.current;
      opened.current = null;
      // ウィンドウを開けなければ、同じタブで移る
      if (away === null || away.closed) {
        window.location.assign(url);
        return;
      }
      away.location.replace(url);
      returning.current = item["authorize_url"] as string;
    });
  // 押した時に空のウィンドウを開く。URL を受け取ってから開くと、ポップアップの止めに掛かる
  const startAway = () => {
    opened.current = window.open("about:blank", "_blank");
    start("install_url");
  };
  // 始められなかったら、行き先の無いウィンドウを閉じる
  useEffect(() => {
    if (busy) return;
    opened.current?.close();
    opened.current = null;
  }, [busy]);
  // 別のウィンドウの GitHub から元のタブに戻ったら、押さずに続ける。GitHub が戻りを渡していればそれを受け取り、
  // 入っている App の設定のページのように戻さないときは、認可のページを通って（許可済みなら操作は無い）読み直す
  useEffect(() => {
    const onBack = () => {
      const url = returning.current;
      if (url === null || document.visibilityState !== "visible") return;
      returning.current = null;
      if (hasGithubReturn(window.sessionStorage)) receive();
      else window.location.assign(url);
    };
    window.addEventListener("focus", onBack);
    document.addEventListener("visibilitychange", onBack);
    return () => {
      window.removeEventListener("focus", onBack);
      document.removeEventListener("visibilitychange", onBack);
    };
  });
  return { start, startAway };
}

export function GithubConnect({ client, io, teamId, returnTo, ready, onLinked, back, linkSingle = false, home }: GithubConnectProps) {
  const { t } = useI18n();
  const online = io.online();
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.projectNew.github.failed" });
  const { run, recheck } = usePressed(action);
  const choice = useRepositoryChoice(home?.wanted);
  const { verified, kept } = choice;
  const linking: Linking = { teamId, onLinked, home, linkSingle, run, setNote: action.setNote, choice };
  const receive = () => receiveReturn(linking);
  const { start, startAway } = useGithubLeave({ teamId, back, wanted: home?.wanted, run, busy: action.busy, receive });
  // 戻りの受け取りは、フロントの送信の口がそろった後の 1 度だけ（認可コードは送り直せない）
  const received = useRef(false);
  useEffect(() => {
    if (!ready || received.current) return;
    received.current = true;
    receive();
  });

  // 選ぶのをやめて、始めるボタンへ戻る。GitHub の側のインストールは残る。選びは残し、「入力に戻る」で開き直せる
  const entries = useRef<HTMLParagraphElement>(null);
  const cancelled = useRef(false);
  const cancel = useCancel({
    busy: action.busy,
    onCancel: () => {
      cancelled.current = true;
      choice.cancel();
      action.setNote(null);
    },
  });
  useEffect(() => {
    if (verified !== null || !cancelled.current) return;
    cancelled.current = false;
    entries.current?.querySelector("button")?.focus();
  }, [verified]);

  const entry = { ref: entries, online, busy: action.busy };
  return (
    <section aria-label={t("screens.projectNew.github.title")} data-section="github">
      {home === undefined ? <h2>{t("screens.projectNew.github.title")}</h2> : null}
      <ActionNotes action={{ ...action, recheck }} online={online} part="github-note" />
      {verified === null && kept !== null ? <KeptNote onRestore={choice.restore} /> : null}
      {home === undefined ? null : (
        <HomeEntry
          {...entry}
          home={home}
          onStart={() => {
            choice.forget();
            choice.close();
            startAway();
          }}
        />
      )}
      {verified === null && home === undefined ? (
        <StartEntries
          {...entry}
          onStart={(url) => {
            choice.forget();
            start(url);
          }}
        />
      ) : null}
      {verified === null ? null : (
        <div ref={cancel.box}>
          {verified.installations.map((candidate) => (
            // 使っているリポジトリを外すときに使えなくなるものは、押す前にボタンの上へ並べてあるので、確かめずに送る（戻すには、もう一度チェックして結ぶ）
            <InstallationChoice key={candidate.installation_id} candidate={candidate} choice={choice} online={online} busy={action.busy} onLink={() => sendLink(linking, verified.state, candidate)} />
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

type EntryProps = { ref: Ref<HTMLParagraphElement>; online: boolean; busy: boolean };

// ndf-home の設定の中の、1 つにした入口。選ぶ欄を開いている間も出す
function HomeEntry({ ref, online, busy, home, onStart }: EntryProps & { home: HomeConnect; onStart: () => void }) {
  const { t } = useI18n();
  return (
    <p ref={ref}>
      <Button variant={home.wanted === null ? "normal" : "primary"} needsConnection={!online} disabled={busy} onClick={onStart}>
        {t(home.label)}
      </Button>
    </p>
  );
}

function StartEntries({ ref, online, busy, onStart }: EntryProps & { onStart: (url: (typeof ENTRIES)[number]["url"]) => void }) {
  const { t } = useI18n();
  return (
    <>
      <p>{t("screens.projectNew.github.lead")}</p>
      <p ref={ref}>
        {ENTRIES.map(({ url, label }) => (
          <Button key={url} needsConnection={!online} disabled={busy} onClick={() => onStart(url)}>
            {t(label)}
          </Button>
        ))}
      </p>
    </>
  );
}

// 導入 1 つの、チームに許すリポジトリのチェックと、結ぶボタン
function InstallationChoice({ candidate, choice, online, busy, onLink }: { candidate: Candidate; choice: RepositoryChoice; online: boolean; busy: boolean; onLink: () => void }) {
  const { t } = useI18n();
  const { isChosen, toggle } = choice;
  return (
    <fieldset className="nd-choices" data-link-installation={candidate.account}>
      <legend>{t("screens.projectNew.github.allow", { account: candidate.account })}</legend>
      {candidate.repositories.map((repo) => (
        <label key={repo.repository_id}>
          <input type="checkbox" name="allowed_repositories" value={repo.name} checked={isChosen(repo)} onChange={() => toggle(repo.repository_id)} />
          <span>{repo.name}</span>
          {/* 結んだ導入のうち今の結びで許していないもの（結んだ後に GitHub で増えたものを含む）。オフで出すので、気付けるように印を付ける */}
          {candidate.linked && !repo.linked ? (
            <span className="nd-note" data-part="unlinked">
              {t("screens.projectNew.github.unlinked")}
            </span>
          ) : null}
        </label>
      ))}
      <LostUses candidate={candidate} chosen={isChosen} />
      <Button variant="primary" needsConnection={!online} disabled={busy || !candidate.repositories.some(isChosen)} onClick={onLink}>
        {t("screens.projectNew.github.link")}
      </Button>
    </fieldset>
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
