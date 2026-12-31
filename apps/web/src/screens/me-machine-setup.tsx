import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, matchPath, useNavigate, useSearchParams } from "react-router";
import { isAppleBrowser } from "../app/browser-environment.ts";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey, Translator } from "../i18n/translate.ts";
import { authSetupPath, routePath, titleKeyOf } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import { Command, LegacyRegister, type LegacyStep } from "./me-machine-legacy.tsx";
import { SetupContext } from "./setup/setup-feed.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { ChangeMarksContext } from "./shared/change-marks.ts";
import { usePollWhile } from "./shared/poll.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { OS_LABEL } from "./shared/run-on-machine.tsx";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// R20 マシンの登録（machine-setup.md の「コマンド 1 つの登録」）。開くと登録コードを作り、OS ごとのコマンドを 1 つ出す。
// マシンが見つかると確認コードを出し、利用者がターミナルで打つ。進みは間隔ごとに読み直し、待っている → 見つかった → 常駐サービス → 動作環境 → 終わり、と自分で進む。
// URL に載せるのは登録の ID（?machine=）だけで、読み直すとサーバーが持つ進みから続ける。登録コードと確認コードはこのページの状態だけが持ち、
// 読み直して消えた確認コードは出し直す。
// ミッションのセッションの会話の案内から開くと、選んだ OS（?os=）と会話の path（?from=）が付く（machine-setup.md の「会話の案内で PC を追加する」）

type Registration = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "machine_registrations.get" }>>, { ok: true }>["item"];
type Os = "macos" | "linux" | "wsl";
type Download = ListRow<"machine_downloads.list">;
/** 受け取ったコード。読み直すと消える */
type Codes = { machineId: string; confirmCode: string | null; commands: { macos: string; linux: string } | null };

// 進みを読み直す間隔（ミリ秒）
const POLL_MS = 2_000;
const OS_LIST: readonly Os[] = ["macos", "linux", "wsl"];
// 登録が閉じて、読み直しを止める段と、その理由の文
const CLOSED_STEPS: Readonly<Partial<Record<Registration["step"], MessageKey>>> = { expired: "screens.me.setup.expired", declined: "screens.me.setup.declined", failed: "screens.me.setup.failed" };

// 前の手順の段（?legacy=）。付いていなければ null
const legacyStepOf = (value: string | null): LegacyStep | null => (value === null ? null : value === "3" ? 3 : value === "2" ? 2 : 1);

/** 登録を案内している会話。path はその会話へ戻る先、session はつながったことを知らせるセッション */
type GuideTalk = { readonly path: string; readonly session: { readonly machine_id: string; readonly session_id: string } };

// ?from= の会話。セッションの会話の path でなければ、案内の無い登録として扱う
function guideTalkOf(from: string | null): GuideTalk | null {
  const { machineId, containerId } = matchPath(routePath("R17"), from ?? "")?.params ?? {};
  return from === null || machineId === undefined || containerId === undefined || !containerId.startsWith("ses_") ? null : { path: from, session: { machine_id: machineId, session_id: containerId } };
}

// 進みを読み直す間隔は、テストが縮める
export type MachineRegisterProps = Pick<RouteScreenProps<"R20">, "client" | "io" | "frame"> & { pollMs?: number };

export function MachineRegisterScreen({ client, io, frame, pollMs = POLL_MS }: MachineRegisterProps) {
  const { t } = useI18n();
  const setup = useContext(SetupContext);
  const [search, setSearch] = useSearchParams();
  // 前の手順へ移って戻っても、出したコードを失わないよう、このページで持つ
  const [codes, setCodes] = useState<Codes | null>(null);
  const spec = useMemo(
    (): ReadSpec<"R20", Download[]> => ({
      reads: [{ op: "machine_downloads.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo: routePath("R20"),
      select: (parts) => rowsOf<Download>(parts["machine_downloads.list"]),
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  const downloads = valueOf(read);
  const legacy = legacyStepOf(search.get("legacy"));
  const from = search.get("from");
  const guide = useMemo(() => guideTalkOf(from), [from]);
  const setParam = (key: "machine" | "legacy", value: string, replace: boolean) =>
    setSearch(
      (before) => {
        const next = new URLSearchParams(before);
        next.set(key, value);
        return next;
      },
      { replace },
    );

  let body: ReactNode;
  if (downloads === null) {
    if (read.kind === "loading") body = <Loading />;
    else if (read.kind === "offline") body = <EmptyState kind="offlineNotCached" nextTo="/" />;
    else if (read.kind === "notFound" || read.kind === "held") body = <EmptyState kind="notFound" nextTo="/" />;
    else body = <ErrorNotice code="unavailable" onRetry={read.reload} />;
  } else if (downloads[0] === undefined) body = <p role="alert">{t("screens.me.register.notReady")}</p>;
  // token を出した段（3）へは履歴を置き換えて移り、「戻る」で入力の段へ戻さない
  else if (legacy !== null) body = <LegacyRegister client={client} io={io} download={downloads[0]} step={legacy} onStep={(step) => setParam("legacy", String(step), step === 3)} />;
  else {
    body = (
      <CommandRegister
        client={client}
        io={io}
        machineId={search.get("machine")}
        codes={codes}
        onCodes={(next) => {
          setCodes(next);
          setParam("machine", next.machineId, true);
        }}
        onLegacy={() => setParam("legacy", "1", false)}
        ready={frame.deviceOpening !== true}
        guide={guide}
        firstOs={OS_LIST.find((os) => os === search.get("os"))}
        pollMs={pollMs}
      />
    );
  }
  return (
    <>
      <TopBar title={t(titleKeyOf("R20"))} description={t("screens.me.setup.lead")} />
      <section className="nd-setup" data-part="machine-register" data-state={downloads === null ? undefined : downloads.length === 0 ? "empty" : "rows"}>
        <Link className="nd-link-block" to={guide?.path ?? routePath(setup.active ? "R18" : "R19")}>
          {t(guide !== null ? "screens.me.setup.backToTalk" : setup.active ? "screens.me.setup.backToSetup" : "screens.me.setup.backToMachines")}
        </Link>
        {body}
      </section>
    </>
  );
}

export type MachineRegisterInlineProps = { client: RouteClient<"R20">; io: ScreenIo; ready: boolean; pollMs?: number };

/**
 * セットアップ（R18）のステップの中に出す、コマンド 1 つの登録。登録の ID は URL でなくこの部品が持ち、R20 へ移らない。
 * 前の手順だけは R20 へ移って行う
 */
export function MachineRegisterInline({ client, io, ready, pollMs = POLL_MS }: MachineRegisterInlineProps) {
  const navigate = useNavigate();
  const [codes, setCodes] = useState<Codes | null>(null);
  return (
    <div data-part="machine-register">
      <CommandRegister
        client={client}
        io={io}
        machineId={codes?.machineId ?? null}
        codes={codes}
        onCodes={setCodes}
        onLegacy={() => void navigate(`${routePath("R20")}?legacy=1`)}
        ready={ready}
        pollMs={pollMs}
      />
    </div>
  );
}

type CommandRegisterProps = {
  client: RouteClient<"R20">;
  io: ScreenIo;
  // URL が持つ登録の ID。まだ作っていなければ null
  machineId: string | null;
  codes: Codes | null;
  onCodes: (codes: Codes) => void;
  // 前の手順（init・register・install）で登録する
  onLegacy: () => void;
  // 端末のデータを開き終えたか。開く前に作ると、二重に届かないかを確かめられない
  ready: boolean;
  pollMs: number;
  // 案内している会話。会話の案内から開いたときだけある
  guide?: GuideTalk | null;
  // 会話で選んだ OS。無ければ、開いている端末から決める
  firstOs?: Os | undefined;
};

function CommandRegister({ client, io, machineId, codes, onCodes, onLegacy, ready, pollMs, guide = null, firstOs }: CommandRegisterProps) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R20"), failed: "screens.me.failed" });
  const online = io.online();
  const [os, setOs] = useState<Os>(() => firstOs ?? (isAppleBrowser() ? "macos" : "linux"));
  const known = codes !== null && codes.machineId === machineId ? codes : null;

  // 登録コードの作成と、確認コードの出し直しの結果。送り直しの成功はコードを null で返すので、消えたときと同じ表示で続ける
  // 離れた後に届いた結果で URL を書き換えると、開いた先からこのページへ戻してしまうので使わない
  const leaving = useRef(false);
  useEffect(() => {
    leaving.current = false;
    return () => {
      leaving.current = true;
    };
  }, []);
  const onIssued = (item: Record<string, unknown>) => {
    if (leaving.current) return;
    onCodes({
      machineId: String(item["machine_id"]),
      confirmCode: typeof item["confirm_code"] === "string" ? item["confirm_code"] : null,
      commands: (item["commands"] as Codes["commands"] | undefined) ?? (item["machine_id"] === known?.machineId ? known?.commands : null) ?? null,
    });
  };
  const issue = () => action.run("machine_registrations.create", guide === null ? {} : { guide: guide.session }, { ids: {} }, "result.confirmed", onIssued);
  const renew = () => {
    if (machineId !== null) action.run("machine_registrations.confirm_code", {}, { ids: { machine_id: machineId } }, "result.confirmed", onIssued);
  };
  // 続ける登録が URL に無ければ、開いたときに 1 回だけ作る
  const started = useRef(false);
  useEffect(() => {
    if (started.current || machineId !== null || !online || !ready) return;
    started.current = true;
    issue();
  }, [machineId, online, ready]);

  const reissue = (primary: boolean) => (
    <Button variant={primary ? "primary" : "normal"} needsConnection={!online} disabled={action.busy} onClick={issue}>
      {t("screens.me.setup.reissue")}
    </Button>
  );
  return (
    <>
      <ActionNotes action={{ ...action, recheck: () => action.recheckAs("result.confirmed", onIssued) }} online={online} />
      {machineId !== null ? (
        // 登録を作り直したら、前の登録の進みを残さない
        <SetupProgress key={machineId} client={client} io={io} machineId={machineId} codes={known} os={os} onOs={setOs} reissue={reissue} onRenew={renew} busy={action.busy} pollMs={pollMs} talkPath={guide?.path ?? null} />
      ) : action.busy || !ready ? (
        <p className="nd-note">{t("common.loading")}</p>
      ) : (
        reissue(true)
      )}
      <p>
        <Button
          onClick={() => {
            leaving.current = true;
            onLegacy();
          }}
        >
          {t("screens.me.setup.legacy")}
        </Button>
      </p>
      <AskDialog action={action} />
    </>
  );
}

const OS_HINT: Record<Os, MessageKey> = { macos: "screens.me.setup.osHint.macos", linux: "screens.me.setup.osHint.linux", wsl: "screens.me.setup.osHint.wsl" };
const DOCKER_FIX: Record<Os, MessageKey> = { macos: "screens.me.setup.dockerFix.macos", linux: "screens.me.setup.dockerFix.linux", wsl: "screens.me.setup.dockerFix.wsl" };

// ビギナーモードで出す、ターミナルの開き方と貼り付け方（beginner-mode.md の「セットアップ」）
const TERMINAL_STEPS: Record<Os, readonly MessageKey[]> = {
  macos: ["screens.me.setup.terminalSteps.macos.open", "screens.me.setup.terminalSteps.copy", "screens.me.setup.terminalSteps.macos.paste"],
  linux: ["screens.me.setup.terminalSteps.linux.open", "screens.me.setup.terminalSteps.copy", "screens.me.setup.terminalSteps.linux.paste"],
  wsl: ["screens.me.setup.terminalSteps.wsl.open", "screens.me.setup.terminalSteps.copy", "screens.me.setup.terminalSteps.wsl.paste"],
};

// 登録の段。番号を付けて並べ、今の段だけ中身を出す
const STAGES: readonly MessageKey[] = ["screens.me.setup.stages.command", "screens.me.setup.stages.connect", "screens.me.setup.stages.environment"];

function Stages({ current, children }: { current: number; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <ol className="nd-setup-steps">
      {STAGES.map((key, index) => (
        <li key={key} data-step-state={index < current ? "done" : index === current ? "open" : "blocked"}>
          <p className="nd-setup-head">
            <span className="nd-setup-no" aria-hidden="true">
              {index < current ? "✓" : index + 1}
            </span>
            <b>{t(key)}</b>
          </p>
          {index === current ? children : null}
        </li>
      ))}
    </ol>
  );
}

type ProgressProps = {
  client: RouteClient<"R20">;
  io: ScreenIo;
  machineId: string;
  // この登録のコード。ページを読み直して消えていれば null
  codes: Codes | null;
  os: Os;
  onOs: (os: Os) => void;
  // 登録コードを作り直すボタン
  reissue: (primary: boolean) => ReactNode;
  // 確認コードを出し直す
  onRenew: () => void;
  busy: boolean;
  pollMs: number;
  // 案内している会話へ戻る先。無ければ null
  talkPath: string | null;
};

// 段ごとの中身は、部品でなく描く関数にする。段が進んでも同じ要素の文が替わり、読み上げが変化を伝える
// PC でコマンドが打たれるのを待つ段。コマンドは 1 回だけ出すので、読み直した後は出せないことを伝える
function waitingStep(t: Translator, { commands, os, onOs, reissue, beginner }: Pick<ProgressProps, "os" | "onOs" | "reissue"> & { commands: Codes["commands"]; beginner: boolean }) {
  return (
    <Stages current={0}>
      <div data-step="waiting">
        {commands === null ? (
          <p>{t("screens.me.setup.commandLost")}</p>
        ) : (
          <>
            <div role="group" aria-label={t("screens.me.setup.osLabel")}>
              {OS_LIST.map((key) => (
                <Button key={key} aria-pressed={key === os} onClick={() => onOs(key)}>
                  {t(OS_LABEL[key])}
                </Button>
              ))}
            </div>
            <p className="nd-note">{t(OS_HINT[os])}</p>
            {beginner ? (
              <ol data-part="terminal-steps">
                {TERMINAL_STEPS[os].map((key) => (
                  <li key={key}>{t(key)}</li>
                ))}
              </ol>
            ) : null}
            <p className="nd-note">{t("screens.me.setup.monitoring")}</p>
            <Command label={t("screens.me.setup.command")} text={os === "macos" ? commands.macos : commands.linux} />
            <p className="nd-note">{t("screens.me.setup.expires")}</p>
          </>
        )}
        <WorkingNote label={t("screens.me.setup.waiting")} />
        {reissue(false)}
      </div>
    </Stages>
  );
}

type FoundProps = Pick<ProgressProps, "os" | "onRenew" | "busy"> & { name: string; confirmCode: string | null; online: boolean };

// PC が見つかり、確認コードの入力を待つ段
function foundStep(t: Translator, { name, os, confirmCode, busy, online, onRenew }: FoundProps) {
  return (
    <Stages current={1}>
      <div data-step="found">
        <p role="status">{t("screens.me.setup.found", { name, os: t(OS_LABEL[os]) })}</p>
        {confirmCode === null ? (
          <>
            <p>{t("screens.me.setup.codeLost")}</p>
            <Button variant="primary" needsConnection={!online} disabled={busy} onClick={onRenew}>
              {t("screens.me.setup.renewCode")}
            </Button>
          </>
        ) : (
          <>
            <p>{t("screens.me.setup.typeCode")}</p>
            <p>
              <code data-part="confirm-code">{confirmCode}</code>
            </p>
          </>
        )}
        <p className="nd-note">{t("screens.me.setup.grants")}</p>
        <p className="nd-note">{t("screens.me.setup.notYours")}</p>
      </div>
    </Stages>
  );
}

// ディスクの予備の領域（disk-space.md の「予備タンク」）を待つ間の文言。Docker を入れ直す手順は出さない
const SETUP_STORAGE = { storage_reserving: "screens.me.setup.storageReserving", docker_not_restarted: "screens.me.setup.dockerNotRestarted" } as const;

// 動作環境の確認の段。足りないものの名前と直し方を出し、直ると次の読み直しで終わりへ進む
function environmentStep(t: Translator, { containers, runtimeOutdated, os, reissue }: Pick<ProgressProps, "os" | "reissue"> & { containers: Registration["containers"]; runtimeOutdated: boolean }) {
  return (
    <Stages current={2}>
      <div data-step="environment">
        <WorkingNote label={t("screens.me.setup.environment")} />
        <ul>
          {containers === "ready" ? null : (
            <li>
              <strong>Docker</strong> {containers === "storage_reserving" || containers === "docker_not_restarted" ? t(SETUP_STORAGE[containers]) : <>{t(containers === "docker_too_old" ? "screens.me.setup.dockerTooOld" : "screens.me.setup.dockerMissing")} {t(DOCKER_FIX[os])}</>}
            </li>
          )}
          {runtimeOutdated ? (
            <li>
              <strong>{t("screens.me.setup.runtimeName")}</strong> {t("screens.me.setup.runtimeOutdated")} {reissue(false)}
            </li>
          ) : null}
        </ul>
      </div>
    </Stages>
  );
}

// 登録が閉じた段。理由と、コードの再発行を出す
function closedStep(t: Translator, { step, reason, reissue }: Pick<ProgressProps, "reissue"> & { step: Registration["step"]; reason: MessageKey }) {
  return (
    <div data-step={step}>
      <p role="alert">{t(reason)}</p>
      {reissue(true)}
    </div>
  );
}

// 常駐サービスを入れている段
function installingStep(t: Translator) {
  return (
    <Stages current={1}>
      <div data-step="installing">
        <WorkingNote label={t("screens.me.setup.installing")} />
      </div>
    </Stages>
  );
}

// 終わりの段。更新では、登録の ID が今あるマシンの ID と違うので、マシンを指さずに開く
function doneStep(t: Translator, { value, machineId, talkPath }: Pick<ProgressProps, "machineId" | "talkPath"> & { value: Registration }) {
  return (
    <div data-step="done">
      <p role="status">{t(value.update ? "screens.me.setup.updated" : "screens.me.setup.done", { name: value.name ?? "" })}</p>
      <p className="nd-note">{t("screens.me.machines.statusHelp")}</p>
      <Link className="nd-button" data-variant="primary" to={talkPath ?? authSetupPath(value.update ? undefined : machineId, true)}>
        {t(talkPath === null ? "screens.me.setup.nextAuth" : "screens.me.setup.continueTalk")}
      </Link>
    </div>
  );
}

// 進みをまだ 1 度も読めていない間
function unreadStep(kind: string, reload: () => void) {
  if (kind === "error") return <ErrorNotice code="unavailable" onRetry={reload} />;
  return kind === "offline" ? <EmptyState kind="offlineNotCached" nextTo="/" /> : <Loading />;
}

const isFinished = (value: Registration): boolean => value.step === "ready" && value.containers === "ready" && !value.runtime_outdated;

/** 今の段。まだ分からなければ null。登録の行は、期限の後しばらくして消えるので、見つからなければ期限切れと同じに扱う */
function stepOf(kind: string, value: Registration | null, codes: Codes | null): Registration["step"] | null {
  if (kind === "notFound") return "expired";
  if (value !== null) return value.step;
  return codes === null ? null : "waiting";
}

// 進みを間隔ごとに読み直して、段ごとの表示を出す
function SetupProgress({ client, io, machineId, codes, os, onOs, reissue, onRenew, busy, pollMs, talkPath }: ProgressProps) {
  const { t, guideMode } = useI18n();
  const online = io.online();
  const spec = useMemo(
    (): ReadSpec<"R20", Registration | null> => ({
      reads: [{ op: "machine_registrations.get", item: { machine_id: machineId } }],
      offline: "unreadable",
      returnTo: routePath("R20"),
      select: (parts) => (parts["machine_registrations.get"] ?? null) as Registration | null,
    }),
    [machineId],
  );
  const read = useScreenRead(spec, client, io);
  const value = valueOf(read);
  const step = stepOf(read.kind, value, codes);
  const closed = step === null ? undefined : CLOSED_STEPS[step];
  const finished = value !== null && isFinished(value);
  usePollWhile(read.reload, !finished && closed === undefined, pollMs, io);
  // 変化の印は一覧にある PC の分だけを読むので、登録した PC は枠の一覧を読み直して加える
  const { reload: reloadFeed } = useContext(SessionFeedContext);
  const marks = useContext(ChangeMarksContext);
  useEffect(() => {
    if (finished && !marks.isInterval()) reloadFeed();
  }, [finished, marks, reloadFeed]);
  const machineOs: Os = value?.os ?? os;

  if (step === null) return unreadStep(read.kind, read.reload);
  if (step === "waiting") return waitingStep(t, { commands: codes?.commands ?? null, os, onOs, reissue, beginner: guideMode === "beginner" });
  if (step === "found") return foundStep(t, { name: value?.name ?? "", os: machineOs, confirmCode: codes?.confirmCode ?? null, busy, online, onRenew });
  if (closed !== undefined) return closedStep(t, { step, reason: closed, reissue });
  if (step === "installing" || value === null) return installingStep(t);
  if (finished) return doneStep(t, { value, machineId, talkPath });
  return environmentStep(t, { containers: value.containers, runtimeOutdated: value.runtime_outdated, os: machineOs, reissue });
}
