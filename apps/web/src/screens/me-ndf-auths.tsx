import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { sealCode } from "@nd-factory/core/sealed-code";
import { useEffect, useMemo, useState } from "react";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { ExternalLinkDialog } from "../ui/external-link-dialog.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import type { ItemState } from "./settings/settings-frame.tsx";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// R19 の「NDF の認証」の項目（#626。machines.md の「画面からの認証」）。マシンが知らせた状態と使用率を出し、その場でログインをやり直し、認証を 1 つずつ外す。
// 認証コードは、マシンが出した公開鍵でこのブラウザーの中で暗号化してから送り、平文はこの部品の入力欄の外へ出さない（送ったら消す）。
// ログインの途中は、マシンが URL とコードを出すまで間隔ごとに読み直す。待っている間は、どの段階でも処理中の印と、今していることの一文を出す（#691）

export type NdfAuths = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "ndf_auths.get" }>>, { ok: true }>["item"];
type Login = NdfAuths["logins"][number];
type Status = NdfAuths["statuses"][number];
type Kind = Status["kind"];

// 読み直す間隔（ミリ秒）
const POLL_MS = 2_000;
// マシンからの応答がこの長さ無ければ、応答が無いと出す（ミリ秒）。nd ランタイムは準備の間 20 秒ごとに知らせ直す
const NO_RESPONSE_MS = 60_000;
// 応答の無さを見直す間隔（ミリ秒）
const STAGE_TICK_MS = 5_000;
const OPEN_STATES: ReadonlySet<Login["state"]> = new Set(["requested", "waiting", "sent", "received"]);
const REQUIRED: readonly Kind[] = ["github", "claude"];
const OPTIONAL: readonly Kind[] = ["codex", "kiro"];

const KIND_KEYS: Record<Kind, { title: MessageKey; lead: MessageKey }> = {
  github: { title: "settings.machines.auth.kinds.github", lead: "settings.machines.auth.leads.github" },
  claude: { title: "settings.machines.auth.kinds.claude", lead: "settings.machines.auth.leads.claude" },
  codex: { title: "settings.machines.auth.kinds.codex", lead: "settings.machines.auth.leads.codex" },
  kiro: { title: "settings.machines.auth.kinds.kiro", lead: "settings.machines.auth.leads.kiro" },
};
const STATE_KEYS: Record<Status["state"], MessageKey> = { unset: "settings.states.unset", ready: "settings.states.done", relogin: "settings.machines.auth.relogin" };
const STATE_TONES = { unset: "neutral", ready: "done", relogin: "failed" } as const;
const PROBLEM_KEYS: Record<NonNullable<Login["problem"]>, MessageKey> = {
  expired: "settings.machines.auth.problems.expired",
  cancelled: "settings.machines.auth.problems.cancelled",
  rejected: "settings.machines.auth.problems.rejected",
  account_in_use: "settings.machines.auth.problems.account_in_use",
  cli_missing: "settings.machines.auth.problems.cli_missing",
  cli_failed: "settings.machines.auth.problems.cli_failed",
  image_failed: "settings.machines.auth.problems.image_failed",
  ndf_mismatch: "settings.machines.auth.problems.ndf_mismatch",
};

const REMOVAL_PROBLEM_KEYS: Partial<typeof PROBLEM_KEYS> = { expired: "settings.machines.auth.removalProblems.expired", account_in_use: "settings.machines.auth.removalProblems.account_in_use" };

/**
 * 進めているログインの、画面に出す段階。connecting マシンがまだ受け取っていない・noResponse マシンから 60 秒応答が無い・image 初回の準備・
 * starting ログインの CLI を起こしている・code コードか URL が出た・checking 許可の後にマシンが確かめている。テストが段階の決め方を照合する @internal
 */
export type LoginStage = "connecting" | "noResponse" | "image" | "starting" | "code" | "checking";

/** @internal */
export function loginStage(login: Pick<Login, "state" | "phase" | "created_at" | "phase_reported_at">, nowMs: number): LoginStage {
  if (login.state === "waiting") return "code";
  if (login.state !== "requested") return "checking";
  const heard = login.phase_reported_at ?? login.created_at;
  if (nowMs - Date.parse(heard) >= NO_RESPONSE_MS) return "noResponse";
  return login.phase ?? "connecting";
}

/** マシンの NDF の認証を読む。マシンがまだ無ければ読まない（null） */
export function useNdfAuths(client: RouteClient<"R19">, io: ScreenIo, machineId: string | null, pollMs = POLL_MS): { value: NdfAuths | null; reload: () => void } {
  const spec = useMemo(
    (): ReadSpec<"R19", NdfAuths | null> => ({
      // マシンが無い間は、画面の一覧と同じ読み出しで置き換える（中身は使わない）
      reads: machineId === null ? [{ op: "machines.list", item: {}, pages: "all" }] : [{ op: "ndf_auths.get", item: { machine_id: machineId } }],
      offline: "unreadable",
      returnTo: routePath("R19"),
      select: (parts) => (machineId === null ? null : ((parts["ndf_auths.get"] ?? null) as NdfAuths | null)),
    }),
    [machineId],
  );
  const read = useScreenRead(spec, client, io);
  const value = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const { reload } = read;
  const online = io.online();
  const polling = online && value?.logins.some((login) => OPEN_STATES.has(login.state)) === true;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(reload, pollMs);
    return () => clearInterval(timer);
  }, [polling, reload, pollMs]);
  return { value, reload };
}

const ready = (value: NdfAuths, kind: Kind) => value.statuses.some((s) => s.kind === kind && s.state === "ready");

/** 項目の状態。再ログインが要るか、必須の認証が残っていれば要対応 */
export function ndfAuthsState(value: NdfAuths | null): ItemState | null {
  if (value === null) return null;
  if (value.statuses.some((s) => s.state === "relogin")) return "action";
  return REQUIRED.every((kind) => ready(value, kind)) ? "done" : "action";
}

/** 項目の行に出す値 */
export function NdfAuthsSummary({ value }: { value: NdfAuths | null }) {
  const { t } = useI18n();
  if (value === null) return null;
  // ダイアログを閉じても準備は続くので、項目の行にも出す
  if (value.logins.some((login) => !login.removal && OPEN_STATES.has(login.state))) return <StatusBadge tone="running" labelKey="settings.machines.auth.preparingValue" />;
  const relogin = value.statuses.find((s) => s.state === "relogin");
  if (relogin !== undefined) return <>{t("settings.machines.auth.reloginValue", { name: relogin.name ?? t(KIND_KEYS[relogin.kind].title) })}</>;
  if (!REQUIRED.every((kind) => ready(value, kind))) return <>{t("settings.machines.auth.requiredLeft")}</>;
  return <>{t("settings.machines.auth.readyValue", { count: value.statuses.filter((s) => s.kind === "claude" && s.state === "ready").length })}</>;
}

type Props = { client: RouteClient<"R19">; io: ScreenIo; machineId: string; value: NdfAuths | null; reload: () => void };

export function NdfAuthsPanel({ client, io, machineId, value, reload }: Props) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState<{ kind: Kind; name: string | null } | null>(null);
  const start = (kind: Kind, account?: string) =>
    action.run("ndf_auth_logins.create", { kind, ...(account === undefined ? {} : { name: account }) }, { ids: { machine_id: machineId } }, "settings.machines.auth.started");
  const remove = () => {
    if (removing === null) return;
    action.run("ndf_auths.delete", { kind: removing.kind, ...(removing.name === null ? {} : { name: removing.name }) }, { ids: { machine_id: machineId } }, "settings.machines.auth.removalStarted");
    setRemoving(null);
  };
  // ログインのコードを端末に残さないよう、写しに置かない。つながらずに開いたら、その旨を出す
  if (value === null) return <p className="nd-note">{t(online ? "common.loading" : "state.offlineNotCached")}</p>;
  const open = value.logins.filter((login) => OPEN_STATES.has(login.state));
  // 最後に閉じたログイン（成功・失敗の知らせ）。種類と名前ごとに新しい 1 つだけ
  const latest = (kind: Kind, account: string | null) => value.logins.find((login) => login.kind === kind && login.name === account) ?? null;
  const row = (kind: Kind) => {
    const statuses = value.statuses.filter((s) => s.kind === kind);
    const status = kind === "claude" ? null : (statuses[0] ?? null);
    const unset = status === null || status.state === "unset";
    const busy = open.some((login) => login.kind === kind && (kind !== "claude" || login.name === null));
    const last = kind === "claude" ? null : latest(kind, null);
    return (
      <li key={kind} data-part={`ndf-auth-${kind}`}>
        <p>
          {kind === "claude" ? null : busy ? (
            <StatusBadge tone="running" labelKey="settings.machines.auth.preparingValue" />
          ) : (
            <StatusBadge tone={STATE_TONES[status?.state ?? "unset"]} labelKey={STATE_KEYS[status?.state ?? "unset"]} />
          )}{" "}
          <strong>{t(KIND_KEYS[kind].title)}</strong>
        </p>
        <p className="nd-note">{t(KIND_KEYS[kind].lead)}</p>
        {kind === "claude" ? (
          <ClaudeAccounts statuses={statuses} logins={value.logins} busy={action.busy} online={online} onRelogin={(account) => start("claude", account)} onRemove={(account) => setRemoving({ kind, name: account })} />
        ) : busy ? null : (
          <>
            <Button needsConnection={!online} disabled={action.busy} onClick={() => start(kind)}>
              {t(unset ? "settings.machines.auth.set" : "settings.machines.auth.retry")}
            </Button>
            {unset ? null : (
              <Button needsConnection={!online} disabled={action.busy} onClick={() => setRemoving({ kind, name: null })}>
                {t("settings.machines.auth.remove")}
              </Button>
            )}
          </>
        )}
        {last !== null && !OPEN_STATES.has(last.state) ? <LoginResult login={last} /> : null}
      </li>
    );
  };
  return (
    <div className="nd-machine-item" data-part="ndf-auths">
      <p className="nd-note">{t("settings.machines.auth.lead")}</p>
      <ActionNotes action={action} online={online} />
      {open.map((login) =>
        login.removal ? (
          <OpenRemoval key={login.login_id} login={login} />
        ) : (
          <OpenLogin key={login.login_id} login={login} client={client} io={io} machineId={machineId} reload={reload} onRetry={() => start(login.kind, login.name ?? undefined)} />
        ),
      )}
      <h3>{t("settings.machines.auth.required")}</h3>
      <ul>{REQUIRED.map(row)}</ul>
      <div data-part="ndf-auth-add">
        <TextField label={t("settings.machines.auth.accountName")} value={name} onChange={setName} />
        <Button
          needsConnection={!online}
          disabled={action.busy || name === ""}
          onClick={() => {
            start("claude", name);
            setName("");
          }}
        >
          {t("settings.machines.auth.addAccount")}
        </Button>
        <p className="nd-note">{t("settings.machines.auth.twoAccounts")}</p>
        <p className="nd-note">{t("settings.machines.auth.noDirectLogin")}</p>
      </div>
      <h3>{t("settings.machines.auth.optional")}</h3>
      <ul>{OPTIONAL.map(row)}</ul>
      <h3>{t("settings.machines.auth.perProject")}</h3>
      <p className="nd-note">{t("settings.machines.auth.perProjectLead")}</p>
      <ConfirmDialog
        open={removing !== null}
        title={t("settings.machines.auth.removeTitle")}
        body={t("settings.machines.auth.removeBody", { name: removing === null ? "" : titleOf(t, removing) })}
        confirmLabel={t("settings.machines.auth.remove")}
        onConfirm={remove}
        onClose={() => setRemoving(null)}
      >
        {value.running_sessions === 0 ? null : (
          <p role="alert">{t(removing?.kind === "claude" ? "settings.machines.auth.removeRunningClaude" : "settings.machines.auth.removeRunning", { count: value.running_sessions })}</p>
        )}
      </ConfirmDialog>
      <AskDialog action={action} />
    </div>
  );
}

const titleOf = (t: ReturnType<typeof useI18n>["t"], { kind, name }: { kind: Kind; name: string | null }): string => (name === null ? t(KIND_KEYS[kind].title) : `${t(KIND_KEYS[kind].title)} ${name}`);

// 登録した Claude アカウントの一覧。名前・状態・使用率と、再ログインと外すボタン
function ClaudeAccounts({ statuses, logins, busy, online, onRelogin, onRemove }: { statuses: readonly Status[]; logins: readonly Login[]; busy: boolean; online: boolean; onRelogin: (name: string) => void; onRemove: (name: string) => void }) {
  const { t } = useI18n();
  if (statuses.length === 0) return <p className="nd-note">{t("settings.machines.auth.noAccounts")}</p>;
  return (
    <ul>
      {statuses.map((s) => {
        const account = s.name ?? "";
        const working = logins.some((login) => login.kind === "claude" && login.name === account && OPEN_STATES.has(login.state));
        const last = logins.find((login) => login.kind === "claude" && login.name === account) ?? null;
        return (
          <li key={account} data-part="ndf-auth-account" data-name={account}>
            <StatusBadge tone={STATE_TONES[s.state]} labelKey={STATE_KEYS[s.state]} /> <strong>{account}</strong>
            {s.usage_percent === null ? null : <span className="nd-note"> {t("settings.machines.auth.usage", { percent: s.usage_percent })}</span>}
            {working ? null : (
              <>
                <Button variant={s.state === "relogin" ? "primary" : "normal"} needsConnection={!online} disabled={busy} onClick={() => onRelogin(account)}>
                  {t("settings.machines.auth.relogin")}
                </Button>
                <Button needsConnection={!online} disabled={busy} onClick={() => onRemove(account)}>
                  {t("settings.machines.auth.remove")}
                </Button>
              </>
            )}
            {last !== null && !OPEN_STATES.has(last.state) ? <LoginResult login={last} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

function LoginResult({ login }: { login: Login }) {
  const { t } = useI18n();
  if (login.state === "succeeded") {
    // 成功は行の状態のラベルが示すので、見た目には重ねず、読み上げにだけ伝える（#711）
    return login.removal ? (
      <p className="nd-note" role="status">
        {t("settings.machines.auth.removed")}
      </p>
    ) : (
      <p className="nd-visually-hidden" role="status">
        {t("settings.machines.auth.succeeded")}
      </p>
    );
  }
  const problem = login.problem ?? "cli_failed";
  return (
    <p className="nd-note" role="alert">
      {t(login.removal ? (REMOVAL_PROBLEM_KEYS[problem] ?? "settings.machines.auth.removalProblems.failed") : PROBLEM_KEYS[problem])}
    </p>
  );
}

// マシンが進めている、認証を外す指示 1 つ。取り消せない
function OpenRemoval({ login }: { login: Login }) {
  const { t } = useI18n();
  return (
    <section className="nd-machine-item" data-part="ndf-auth-removal">
      <WorkingNote label={t("settings.machines.auth.removing", { name: titleOf(t, login) })} />
    </section>
  );
}

// 進めているログイン 1 つ。マシンの用意を待ち、URL とコードを出し、Claude アカウントは認証コードを暗号化して送る
function OpenLogin({ login, client, io, machineId, reload, onRetry }: { login: Login; client: RouteClient<"R19">; io: ScreenIo; machineId: string; reload: () => void; onRetry: () => void }) {
  const { t, now } = useI18n();
  const [, setTick] = useState(0);
  // 読み直しで値が変わらなくても、応答の無さを見直す
  useEffect(() => {
    if (login.state !== "requested") return;
    const timer = setInterval(() => setTick((n) => n + 1), STAGE_TICK_MS);
    return () => clearInterval(timer);
  }, [login.state]);
  const stage = loginStage(login, now());
  const action = useSettingsAction(client, io, { returnTo: routePath("R19"), failed: "screens.me.failed", reload });
  const online = io.online();
  const [code, setCode] = useState("");
  const [sealing, setSealing] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const ids = { machine_id: machineId, login_id: login.login_id };
  const send = async () => {
    if (login.public_key === null || code.trim() === "") return;
    setSealing(true);
    try {
      const sealed = await sealCode(login.public_key, code.trim());
      setCode("");
      action.run("ndf_auth_logins.code", { sealed }, { ids }, "settings.machines.auth.codeSent");
    } finally {
      setSealing(false);
    }
  };
  const title = titleOf(t, login);
  return (
    <section className="nd-machine-item" data-part="ndf-auth-login" data-state={login.state} data-stage={stage} aria-label={title}>
      <p>
        <strong>{title}</strong>
      </p>
      <ActionNotes action={action} online={online} />
      {stage === "connecting" ? <WorkingNote label={t("settings.machines.auth.connecting")} /> : null}
      {stage === "image" ? <WorkingNote label={t("settings.machines.auth.imageBuilding")} steps={login.build_steps} since={login.image_started_at} /> : null}
      {stage === "starting" ? <WorkingNote label={t("settings.machines.auth.starting")} /> : null}
      {stage === "noResponse" ? (
        <div role="alert" data-part="ndf-auth-no-response">
          <p>{t("settings.machines.auth.noResponse")}</p>
          <p className="nd-note">{t("settings.machines.auth.noResponseHelp")}</p>
          <Button
            variant="primary"
            needsConnection={!online}
            disabled={action.busy}
            onClick={() => action.run("ndf_auth_logins.cancel", {}, { ids }, "settings.machines.auth.cancelled", onRetry)}
          >
            {t("settings.machines.auth.retry")}
          </Button>
        </div>
      ) : null}
      {login.state === "waiting" && login.url !== null ? (
        <>
          {login.user_code === null ? null : (
            <>
              <p>{t("settings.machines.auth.enterCode")}</p>
              <p className="nd-command" data-part="ndf-auth-user-code">
                <code>{login.user_code}</code>
              </p>
            </>
          )}
          <Button variant="primary" onClick={() => setLink(login.url)}>
            {t("settings.machines.auth.openSite")}
          </Button>
          {login.public_key === null ? (
            <>
              <WorkingNote label={t("settings.machines.auth.waitingApproval", { name: t(KIND_KEYS[login.kind].title) })} />
              <p className="nd-note">{t("settings.machines.auth.waitingDevice")}</p>
            </>
          ) : (
            <>
              <p className="nd-note">{t("settings.machines.auth.pasteLead")}</p>
              <TextField label={t("settings.machines.auth.code")} value={code} onChange={setCode} secret />
              <Button variant="primary" needsConnection={!online} disabled={action.busy || sealing || code.trim() === ""} onClick={() => void send()}>
                {t("settings.machines.auth.sendCode")}
              </Button>
              <p className="nd-note">{t("settings.machines.auth.sealedNote")}</p>
            </>
          )}
        </>
      ) : null}
      {stage === "checking" ? <WorkingNote label={t("settings.machines.auth.checking")} /> : null}
      <Button needsConnection={!online} disabled={action.busy} onClick={() => action.run("ndf_auth_logins.cancel", {}, { ids }, "settings.machines.auth.cancelled")}>
        {t("common.cancel")}
      </Button>
      {link === null ? null : <ExternalLinkDialog href={link} onClose={() => setLink(null)} />}
      <AskDialog action={action} />
    </section>
  );
}
