import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { authSetupPath, machineSettingsPath, routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import { type SessionFeed, SessionFeedContext } from "./local/session-feed.ts";
import { AddAccountForm, AddAccountResult } from "./me-ndf-auth-add.tsx";
import { accountToAdd, type AuthTarget, connected, type MachineAuths, matchesTarget, type MissingAuth, missingAuths, type SetupRun, type SetupStep, setupStep, withTried } from "./me-ndf-auth-steps.ts";
import { canStopUsing, KIND_KEYS, LoginResult, type NdfAuths, OPEN_STATES, OpenLogin, POLL_MS, saveUnused, titleOf } from "./me-ndf-auths.tsx";
import { readNdfAuths, SetupContext } from "./setup/setup-feed.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { usePollTargets } from "./shared/poll.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { useVisibleReload } from "./shared/visible-reload.ts";

// R14 の「NDF の認証」の項目（#895。account-auth.md の「決定 3: 続けて許可するページ」）。すべての PC の足りない認証を並べ、?machine= の PC では、足りない認証を 1 件ずつ続けて許可する。
// 認証は PC ごとのままで、ログインの部品と操作は R19 の「NDF の認証」（me-ndf-auths.tsx）と同じものを使う。認証の状態は端末に残さない

type Machine = ListRow<"machines.list">;
export type AuthSetup = {
  // 枠の PC の一覧を読めたか
  feed: SessionFeed["kind"];
  machines: readonly MachineAuths[];
  // 1 度は読み終えたか。読み終えても value が null の PC は、読めなかったもの
  settled: boolean;
  reload: () => void;
  // 始めたログインが一覧に載るまで、この PC を読み直し続ける
  follow: (machineId: string | null) => void;
};

/** すべての PC の認証を読み、足りない認証を求める。PC の一覧は枠が読んだ値を使う */
export function useAuthSetup(client: RouteClient<"R14">, io: ScreenIo, pollMs = POLL_MS): AuthSetup {
  const { kind: feed, machines } = useContext(SessionFeedContext);
  const online = io.online();
  const [auths, setAuths] = useState<ReadonlyMap<string, { at: number; value: NdfAuths }>>(new Map());
  const [settled, setSettled] = useState(false);
  const [followed, follow] = useState<string | null>(null);
  const sent = useRef(0);
  const read = useCallback(
    (key: string) => {
      if (key === "") return;
      const at = ++sent.current;
      void readNdfAuths(client, key.split(","))
        .then(
          // 後に送った読み出しの値を、遅れて届いた古い値で戻さない
          (found) => setAuths((before) => new Map([...before, ...[...found].filter(([id]) => (before.get(id)?.at ?? 0) < at).map(([id, value]) => [id, { at, value }] as const)])),
          // 読めなければ前の値のままにし、次の読み直しを待つ
          () => {},
        )
        .then(() => setSettled(true));
    },
    [client],
  );
  // 枠の一覧は 5 秒ごとに新しい配列で届くので、ID が変わったときだけ読み直す
  const key = machines.map((m) => m.machine_id).join(",");
  const reload = useCallback(() => read(key), [read, key]);
  useEffect(() => {
    if (online) reload();
  }, [online, reload]);
  useVisibleReload(reload, io);
  // ログインか削除の途中の PC だけを、間隔ごとに読み直す。終わった PC は、もう 1 回読んでから止める
  const polled = machines
    .map((m) => m.machine_id)
    .filter((id) => id === followed || auths.get(id)?.value.logins.some((login) => OPEN_STATES.has(login.state)) === true);
  const readPolled = useCallback((ids: readonly string[]) => read(ids.join(",")), [read]);
  usePollTargets(readPolled, polled, pollMs, io);
  return useMemo(() => {
    const valueOf = (machine: Machine) => auths.get(machine.machine_id)?.value ?? null;
    return {
      feed,
      machines: machines.map((machine) => {
        const value = valueOf(machine);
        const others = machines.filter((other) => other !== machine).flatMap((other) => valueOf(other) ?? []);
        return { machine, value, missing: value === null ? [] : missingAuths(value, others) };
      }),
      settled,
      reload,
      follow,
    };
  }, [feed, machines, auths, settled, reload]);
}

/** すべての PC の足りない件数。まだ読めていない PC があるか、PC が無ければ null */
export function missingCount({ machines }: AuthSetup): number | null {
  if (machines.length === 0 || machines.some((m) => m.value === null)) return null;
  return machines.reduce((sum, m) => sum + m.missing.length, 0);
}

// Claude アカウントの追加の段（#927）。ページを開いている間だけ持つ。読み直した後は、足りない認証から続ける。
// form は名前と PC を選ぶ、run は選んだ PC を前から 1 台ずつ許可する。passed は終えたか飛ばした PC の数
type Adding = { kind: "form" } | { kind: "run"; name: string; machineIds: readonly string[]; passed: number };

type PanelProps = { client: RouteClient<"R14">; io: ScreenIo; setup: AuthSetup };

export function AuthSetupPanel({ client, io, setup }: PanelProps) {
  const { t } = useI18n();
  const [search, setSearch] = useSearchParams();
  // 一覧で「続けて許可」を押した PC か、「次へ」が ?start=1 で指した PC。開いてすぐ 1 件目を始める
  const [pressed, setPressed] = useState<string | null>(() => (search.get("start") === "1" ? search.get("machine") : null));
  // 読み直しで始め直さないよう、?start= は受けたら URL から外す
  const starting = search.has("start");
  useEffect(() => {
    if (starting)
      setSearch(
        (before) => {
          const next = new URLSearchParams(before);
          next.delete("start");
          return next;
        },
        { replace: true },
      );
  }, [starting, setSearch]);
  const show = (machineId: string | null) => {
    setPressed(machineId);
    setSearch(
      (before) => {
        const next = new URLSearchParams(before);
        if (machineId === null) next.delete("machine");
        else next.set("machine", machineId);
        return next;
      },
      { replace: true },
    );
  };
  const [adding, setAdding] = useState<Adding | null>(null);
  const opener = useRef<HTMLDivElement>(null);
  const wasAdding = useRef(false);
  // 追加を閉じたら、開いたボタンへフォーカスを戻す
  useEffect(() => {
    if (adding === null && wasAdding.current) opener.current?.querySelector("button")?.focus();
    wasAdding.current = adding !== null;
  }, [adding]);
  const chosen = setup.machines.find((m) => m.machine.machine_id === search.get("machine"));
  let body;
  if (!io.online()) body = <p className="nd-note">{t("state.offlineNotCached")}</p>;
  else if (chosen !== undefined && chosen.value !== null) {
    const id = chosen.machine.machine_id;
    body = <Wizard key={id} {...{ client, io, setup }} auths={chosen} value={chosen.value} startNow={pressed === id} onClose={() => show(null)} />;
  } else if (setup.machines.length === 0 && setup.feed !== "ready") {
    body = <p className="nd-note">{t(setup.feed === "loading" ? "common.loading" : reasonKey("unavailable"))}</p>;
  } else if (setup.machines.length === 0) {
    body = (
      <>
        <p>{t("settings.authSetup.noMachines")}</p>
        <Link className="nd-button" to={routePath("R20")}>
          {t("screens.me.machines.register")}
        </Link>
      </>
    );
  } else if (adding?.kind === "form") {
    body = <AddAccountForm {...{ client, io, setup }} onStart={(name, machineIds) => setAdding({ kind: "run", name, machineIds, passed: 0 })} onClose={() => setAdding(null)} />;
  } else if (adding?.kind === "run") {
    body = <AddAccountRun {...{ client, io, setup }} run={adding} onPassed={(passed) => setAdding({ ...adding, passed })} onAgain={() => setAdding({ kind: "form" })} onClose={() => setAdding(null)} />;
  } else {
    body = (
      <>
        <ul className="nd-auth-rows">
          {setup.machines.map((m) => (
            <MachineLine key={m.machine.machine_id} {...{ client, io }} reload={setup.reload} auths={m} settled={setup.settled} onStart={() => show(m.machine.machine_id)} />
          ))}
        </ul>
        <div ref={opener}>
          <Button onClick={() => setAdding({ kind: "form" })}>{t("settings.machines.auth.addAccount")}</Button>
        </div>
      </>
    );
  }
  return (
    <div className="nd-machine-item nd-auth-panel" data-part="auth-setup">
      <p className="nd-note">{t("settings.machines.auth.lead")}</p>
      {body}
    </div>
  );
}

type AddRunProps = PanelProps & { run: Extract<Adding, { kind: "run" }>; onPassed: (passed: number) => void; onAgain: () => void; onClose: () => void };

// 選んだ PC を前から 1 台ずつ、続けて許可と同じ部品で許可する（#927）。順は戻らないので、途中でつながった PC が、進んでいるログインに割り込まない
function AddAccountRun({ client, io, setup, run: { name, machineIds, passed }, onPassed, onAgain, onClose }: AddRunProps) {
  const { t } = useI18n();
  const at = machineIds.findIndex((id, i) => i >= passed && setup.machines.some((m) => m.machine.machine_id === id && m.value !== null));
  const auths = setup.machines.find((m) => m.machine.machine_id === machineIds[at]);
  if (auths === undefined || auths.value === null) return <AddAccountResult name={name} machines={setup.machines.filter((m) => machineIds.includes(m.machine.machine_id))} {...{ onAgain, onClose }} />;
  return (
    <>
      <p className="nd-note" data-part="auth-add-progress">
        {t("settings.authSetup.addProgress", { name, at: at + 1, total: machineIds.length })}
      </p>
      <Wizard key={auths.machine.machine_id} {...{ client, io, setup, auths, onClose }} value={auths.value} startNow adding={{ name, onNext: () => onPassed(at + 1) }} />
    </>
  );
}

// 「この PC では使わない」にした認証と、「使う」に戻すボタン（#896）。設定済みの認証は出さない。印だけを変えるので、PC がつながっていなくても押せる
function UnusedAuths({ client, io, machineId, value, reload }: Pick<PanelProps, "client" | "io"> & { machineId: string; value: NdfAuths; reload: () => void }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: authSetupPath(machineId), failed: "screens.me.failed", reload });
  const unused = value.unused.filter((auth) => !value.statuses.some((s) => s.kind === auth.kind && s.name === auth.name && s.state === "ready"));
  return (
    <div className="nd-auth-unused" data-part="auth-setup-unused">
      <ActionNotes action={action} online />
      {unused.length === 0 ? null : (
        <>
          <p className="nd-note">{t("settings.authSetup.unusedLead")}</p>
          <ul>
            {unused.map((auth) => (
              <li key={`${auth.kind}:${auth.name ?? ""}`}>
                <span>{titleOf(t, auth)}</span>
                <Button disabled={action.busy} aria-label={t("settings.authSetup.useName", { name: titleOf(t, auth) })} onClick={() => saveUnused(action, machineId, auth, false)}>
                  {t("settings.machines.auth.use")}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      <AskDialog action={action} />
    </div>
  );
}

type LineProps = Pick<PanelProps, "client" | "io"> & { auths: MachineAuths; settled: boolean; reload: () => void; onStart: () => void };

// PC 1 台の行。足りない件数と名前・「続けて許可」・その PC の設定へのリンク・使わない認証
function MachineLine({ client, io, auths, settled, reload, onStart }: LineProps) {
  const { t } = useI18n();
  const { machine, value, missing } = auths;
  const working = value?.logins.some((login) => !login.removal && OPEN_STATES.has(login.state)) === true;
  const names = missing.map((auth) => (auth.relogin ? t("settings.authSetup.reloginName", { name: titleOf(t, auth) }) : titleOf(t, auth)));
  return (
    <li className="nd-auth-row" data-part="auth-setup-machine" data-machine={machine.machine_id}>
      <div className="nd-auth-line">
        <span className="nd-auth-state">
          {value === null ? null : missing.length === 0 ? (
            <StatusBadge tone="done" labelKey="settings.states.done" />
          ) : (
            <StatusBadge tone="waiting" text={t("settings.authSetup.missing", { count: missing.length })} />
          )}
        </span>
        <strong className="nd-auth-name">{machine.name}</strong>
        <div className="nd-auth-note">
          <p className="nd-note">
            {value === null
              ? t(settled ? reasonKey("unavailable") : "common.loading")
              : missing.length === 0
                ? t("settings.authSetup.none")
                : t("settings.authSetup.missingNames", { names: names.join(t("screens.setup.separator")) })}
          </p>
          {missing.length > 0 && !connected(auths) ? <p>{t("settings.authSetup.notConnected")}</p> : null}
        </div>
        <div className="nd-auth-actions">
          {missing.length === 0 ? null : (
            <Button variant="primary" disabled={!connected(auths)} onClick={onStart}>
              {working ? t("settings.authSetup.resume") : t("settings.authSetup.start", { count: missing.length })}
            </Button>
          )}
          <Link className="nd-button" to={machineSettingsPath(machine.machine_id, "auth")}>
            {t("settings.authSetup.openMachine")}
          </Link>
        </div>
      </div>
      {value === null ? null : <UnusedAuths {...{ client, io, value, reload }} machineId={machine.machine_id} />}
    </li>
  );
}

type WizardProps = PanelProps & { auths: MachineAuths; value: NdfAuths; startNow: boolean; onClose: () => void; adding?: AddingHere };
// Claude アカウントの追加で、この PC に足す名前。onNext は、この PC が済むか、飛ばすか、つながっていないときに呼ぶ
type AddingHere = { name: string; onNext: () => void };

// 自動で次に始める認証。名前の決まっていない Claude アカウントは、入っている名前で始める。その名前をこの PC が使っていれば、名前を入れてもらう
function nextTarget(step: SetupStep, value: NdfAuths): AuthTarget | null {
  if (step.kind === "start") return step.target;
  return step.kind === "name" && !nameTaken(value, DEFAULT_ACCOUNT) ? { kind: "claude", name: DEFAULT_ACCOUNT } : null;
}

// 今の段が受け持つ認証。残りが無ければ null
function currentTarget(step: SetupStep): AuthTarget | null {
  if (step.kind === "finished") return null;
  return step.kind === "login" ? step.login : step.target;
}

// セットアップの途中なら、この PC の認証がそろったところでセットアップ（R18）へ戻す。手で戻る 1 手を無くす（fewer-actions.md の「セットアップ」）
function useBackToSetup(finished: boolean) {
  const inSetup = useContext(SetupContext).active;
  const navigate = useNavigate();
  const backToSetup = inSetup && finished;
  useEffect(() => {
    if (backToSetup) void navigate(routePath("R18"));
  }, [backToSetup, navigate]);
}

// Claude アカウントの追加では、この PC が済むか飛ばすと次の PC へ進む。進むところなら真を返す
function usePassToNext(adding: AddingHere | undefined, done: boolean): boolean {
  const passing = adding !== undefined && done;
  const nextRef = useRef(adding?.onNext);
  nextRef.current = adding?.onNext;
  useEffect(() => {
    if (passing) nextRef.current?.();
  }, [passing]);
  return passing;
}

// 続けて許可の進み。始めたログインを追い、前が済んだら次を始める。busy は、送っているか、始めたログインが一覧に載るのを待つ間
function useWizard({ client, io, setup, auths, value, startNow, adding }: WizardProps) {
  const machineId = auths.machine.machine_id;
  const returnTo = authSetupPath(machineId);
  const { reload, follow } = setup;
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });
  const [run, setRun] = useState<SetupRun>({ running: startNow, tried: [], skipped: [] });
  const account = adding?.name;
  const missing = useMemo(() => withTried(account === undefined ? auths.missing : accountToAdd(value, account), value, run.tried), [account, auths.missing, value, run.tried]);
  // 始めたログイン。一覧に載るまで、次を決めずに待つ
  const [created, setCreated] = useState<string | null>(null);
  const waiting = created !== null && !value.logins.some((login) => login.login_id === created);
  const step = setupStep(missing, value, run);
  const busy = action.busy || waiting;
  const ready = connected(auths) && !busy;

  const start = ({ kind, name }: AuthTarget) => {
    setRun((before) => ({ ...before, running: true, tried: [...before.tried, { kind, name }] }));
    action.run("ndf_auth_logins.create", { kind, ...(name === null ? {} : { name }) }, { ids: { machine_id: machineId } }, "settings.machines.auth.started", (item) => setCreated(String(item["login_id"])));
  };
  // 進んでいるログインは、止めてから印を付ける。残すと、次の認証を始められない
  const stopUsing = (auth: AuthTarget) => {
    const mark = () => saveUnused(action, machineId, auth, true);
    if (step.kind === "login" && matchesTarget(auth, step.login)) action.run("ndf_auth_logins.cancel", {}, { ids: { machine_id: machineId, login_id: step.login.login_id } }, "settings.machines.auth.cancelled", mark);
    else mark();
  };
  const skip = (target: AuthTarget) => setRun((before) => ({ ...before, running: true, skipped: [...before.skipped, target] }));
  const restart = () => setRun({ running: true, tried: [], skipped: [] });
  useEffect(() => {
    follow(waiting ? machineId : null);
    return () => follow(null);
  }, [follow, waiting, machineId]);
  useEffect(() => {
    if (created !== null && !waiting) setCreated(null);
  }, [created, waiting]);
  // 読み直した後と別の端末でも、進んでいるログインが済んだら次へ進む
  const open = step.kind === "login" ? step.login : null;
  useEffect(() => {
    if (open !== null) setRun((before) => (before.running && before.tried.some((login) => matchesTarget(open, login)) ? before : { ...before, running: true, tried: [...before.tried, { kind: open.kind, name: open.name }] }));
  }, [open]);
  const next = ready ? nextTarget(step, value) : null;
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    if (next !== null) startRef.current(next);
    // 始めると tried に入り、段が start でなくなる。同じ認証を 2 度始めない
  }, [next]);
  return { machineId, returnTo, reload, action, missing, skipped: run.skipped, step, busy, ready, start, stopUsing, skip, restart };
}

type WizardState = ReturnType<typeof useWizard>;

// 今の段の中身。段は setupStep が決める
function WizardStep({ client, io, wizard }: Pick<PanelProps, "client" | "io"> & { wizard: WizardState }) {
  const { t } = useI18n();
  const { machineId, returnTo, reload, missing, step, busy, ready, start, skip, restart } = wizard;
  if (busy) return <WorkingNote label={t("settings.machines.auth.connecting")} />;
  switch (step.kind) {
    case "login":
      return (
        <>
          {step.login.kind === "claude" ? null : <p className="nd-note">{t(KIND_KEYS[step.login.kind].lead)}</p>}
          {step.login.kind === "github" ? <p className="nd-note">{t("settings.machines.auth.workflowLead")}</p> : null}
          <OpenLogin key={step.login.login_id} {...{ client, io, machineId, returnTo, reload }} login={step.login} onRetry={() => start(step.login)} />
          <p className="nd-note">{t("settings.authSetup.nextLead")}</p>
        </>
      );
    case "stopped":
      return (
        <>
          <LoginResult login={step.login} />
          <div className="nd-auth-actions">
            <Button variant="primary" disabled={!ready} onClick={() => start(step.login)}>
              {t("settings.machines.auth.retry")}
            </Button>
            <Button onClick={() => skip(step.target)}>{t("settings.authSetup.skip")}</Button>
          </div>
        </>
      );
    case "name":
      return <AccountNameForm disabled={!ready} onSubmit={(account) => start({ kind: "claude", name: account })} />;
    case "start":
    case "idle":
      return (
        <>
          <p className="nd-note">{t("settings.authSetup.startLead")}</p>
          <div className="nd-auth-actions">
            <Button variant="primary" disabled={!ready} onClick={restart}>
              {t("settings.authSetup.start", { count: missing.length })}
            </Button>
          </div>
        </>
      );
    case "finished":
      return null;
  }
}

// 足りない認証 1 件の行。飛ばしたか、ログインが切れたかを名前に添える
function MissingItem({ auth, current, wizard }: { auth: MissingAuth; current: AuthTarget; wizard: WizardState }) {
  const { t } = useI18n();
  const { skipped, busy, stopUsing } = wizard;
  const name = titleOf(t, auth);
  const isSkipped = skipped.some((target) => matchesTarget(auth, target));
  return (
    <li aria-current={matchesTarget(auth, current) ? "step" : undefined}>
      {isSkipped ? t("settings.authSetup.skippedName", { name }) : auth.relogin ? t("settings.authSetup.reloginName", { name }) : name}
      {canStopUsing(auth) ? (
        <Button disabled={busy} aria-label={t("settings.authSetup.stopUsingName", { name })} onClick={() => stopUsing(auth)}>
          {t("settings.machines.auth.stopUsing")}
        </Button>
      ) : null}
    </li>
  );
}

// 足りない認証の一覧と、今の認証。Claude アカウントの追加では、件数を出さない
function MissingList({ current, wizard, counted }: { current: AuthTarget; wizard: WizardState; counted: boolean }) {
  const { t } = useI18n();
  const { missing } = wizard;
  return (
    <>
      {counted ? <p className="nd-note">{t("settings.authSetup.missing", { count: missing.length })}</p> : null}
      <ol className="nd-auth-unused">
        {missing.map((auth) => (
          <MissingItem key={`${auth.kind}:${auth.name ?? ""}`} {...{ auth, current, wizard }} />
        ))}
      </ol>
      {/* 次へ進んだことを、読み上げにも伝える */}
      <p role="status">
        <strong>{titleOf(t, current)}</strong>
      </p>
    </>
  );
}

// 1 台の PC の続けて許可。進みは useWizard が持ち、ここは済んだ後の行き先と、並べ方だけを決める
function Wizard(props: WizardProps) {
  const { client, io, auths, value, onClose, adding } = props;
  const { t } = useI18n();
  const wizard = useWizard(props);
  const { machineId, reload, action, missing, step, busy } = wizard;
  const { name } = auths.machine;
  const canStart = connected(auths);
  const finished = step.kind === "finished";
  useBackToSetup(adding === undefined && finished && !busy);

  // つながっていない PC も飛ばすが、進んでいるログインは残さない
  const passing = usePassToNext(adding, !busy && (finished || (!canStart && step.kind !== "login")));
  if (passing) return null;

  const current = currentTarget(step);
  return (
    <section data-part="auth-setup-wizard" data-machine={machineId} data-step={step.kind}>
      <h3>{t("settings.authSetup.heading", { name })}</h3>
      {current === null ? (
        <p role="status">{missing.length === 0 ? t("settings.authSetup.complete", { name }) : t("settings.authSetup.left", { count: missing.length })}</p>
      ) : (
        <MissingList {...{ current, wizard }} counted={adding === undefined} />
      )}
      {current === null || canStart ? null : <p role="status">{t("settings.authSetup.notConnected")}</p>}
      {/* 始めたことは、下のログインの表示が示す */}
      {action.note?.key === "settings.machines.auth.started" ? null : <ActionNotes action={action} online />}
      <WizardStep {...{ client, io, wizard }} />
      <UnusedAuths {...{ client, io, machineId, value, reload }} />
      <p>
        <Button onClick={onClose}>{t(finished ? "common.close" : "settings.authSetup.later")}</Button>
      </p>
      <AskDialog action={action} />
    </section>
  );
}

// 比べる PC の無い 1 台目の PC で、Claude アカウントの名前を決める
const DEFAULT_ACCOUNT = "main";

// この PC が、その名前の Claude アカウントを持つか、使わないにしたか
const nameTaken = (value: NdfAuths, name: string): boolean =>
  value.statuses.some((s) => s.kind === "claude" && s.name === name) || value.unused.some((auth) => auth.kind === "claude" && auth.name === name);

function AccountNameForm({ disabled, onSubmit }: { disabled: boolean; onSubmit: (name: string) => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(DEFAULT_ACCOUNT);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (name !== "") onSubmit(name);
      }}
    >
      <TextField label={t("settings.machines.auth.accountName")} value={name} saved={DEFAULT_ACCOUNT} onChange={setName} />
      <Button type="submit" variant="primary" disabled={disabled || name === ""}>
        {t("settings.authSetup.startLogin")}
      </Button>
    </form>
  );
}
