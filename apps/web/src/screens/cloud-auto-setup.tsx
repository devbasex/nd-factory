import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { sealCode } from "@nd-factory/core/sealed-code";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { projectSettingsPath, routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { CopyResult, useCopy } from "../ui/copy-button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { useExternalLink } from "../ui/external-link.ts";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge, type Tone } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import { accountItem, CandidateChoice, CandidateView, pickedOf } from "./cloud-candidates.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { SsoField, ssoErrors, type SsoValues } from "./secret-parts.tsx";
import { usePollWhile } from "./shared/poll.ts";
import { type ReadSpec, type ScreenReadView, useScreenRead, valueOf } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// クラウドの連携の「自動設定」（docs/nd-factory/detail/secrets.md の「自動設定のフロント」）。ログイン・対象の選択・実行の前の確かめ・進み具合・結果を、押したクラウドの欄の中に出す。
// 準備は本人の PC が行い、ここは cloud_setups.get を間隔ごとに読んで今の段を出す。ページを閉じても進み、開き直すと今の段から出る。
// 貼り付けたコードは、PC が出した公開鍵でこのブラウザーの中で暗号化してから送る

const WORDS = "screens.cloudFederation.auto";
type Setups = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "cloud_setups.get" }>>, { ok: true }>["item"];
export type CloudSetup = Setups["setups"][number];
type Step = NonNullable<CloudSetup["step"]>;

// 読み直す間隔（ミリ秒）
const POLL_MS = 2_000;
const CLOSED: ReadonlySet<CloudSetup["state"]> = new Set(["saved", "failed", "cancelled"]);
export const isOpenSetup = (setup: CloudSetup): boolean => !CLOSED.has(setup.state);

/** 自分が最後に始めた準備を、クラウドごとに読む。進めている間は読み直す */
export function useCloudSetups(client: RouteClient<"R28">, io: ScreenIo, projectId: string): ScreenReadView<Setups> {
  const spec = useMemo(
    (): ReadSpec<"R28", Setups> => ({
      reads: [{ op: "cloud_setups.get", item: { project_id: projectId } }],
      offline: "unreadable",
      returnTo: projectSettingsPath(projectId),
      select: (parts) => parts["cloud_setups.get"] as Setups,
    }),
    [projectId],
  );
  const read = useScreenRead(spec, client, io);
  usePollWhile(read.reload, valueOf(read)?.setups.some(isOpenSetup) === true, POLL_MS, io);
  return read;
}

type Portal = { start_url: string; region: string };
export type AutoSetup = {
  readonly action: SettingsAction;
  /** 動いている準備を 1 つ進める */
  step(verb: "code" | "target" | "confirm" | "cancel", setup: CloudSetup, values: object, done: MessageKey): void;
  /** 進めている準備を取り消し、同じ PC で、会社のアクセスポータルのログインから始め直す */
  toPortal(setup: CloudSetup, portal: Portal): void;
  /** 使う PC を選ぶ欄。1 台なら聞かない */
  readonly choice: ReactNode;
  readonly button: ReactNode;
  /** 押せない理由と次にすること */
  readonly reason: ReactNode;
};

type AutoProps = { client: RouteClient<"R28">; io: ScreenIo; projectId: string; cloud: CloudName; read: ScreenReadView<Setups> | null; busy: boolean; again: boolean };

/** 「自動設定」のボタンと、準備を進める操作 */
export function useAutoSetup({ client, io, projectId, cloud, read, busy, again }: AutoProps): AutoSetup {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const action = useSettingsAction(client, io, { returnTo: projectSettingsPath(projectId), routeProjectId: projectId, failed: "screens.me.failed" });
  const [selected, select] = useState<string | null>(null);
  const online = feed.machines.filter(({ state }) => state === "online");
  const usable = online.filter(({ cloud_setup }) => cloud_setup);
  // 選んだ PC が途中でつながらなくなったら、使える PC に替える
  const machine = usable.find(({ machine_id }) => machine_id === selected) ?? usable[0];

  const create = (machine_id: string, portal: Portal | null) =>
    action.run("cloud_setups.create", { cloud, machine_id, ...(cloud === "aws" ? { portal } : {}) }, { ids: { project_id: projectId } }, `${WORDS}.started`);
  const step: AutoSetup["step"] = (verb, { setup_id }, values, done) => action.run(`cloud_setups.${verb}`, values, { ids: { project_id: projectId, cloud, setup_id } }, done);

  const reasonOf = (): ReactNode => {
    if (read === null) return null;
    if (valueOf(read) === null) {
      if (read.kind === "loading") return <p className="nd-note">{t("common.loading")}</p>;
      return (
        <>
          <p>{t(`${WORDS}.unread`)}</p>
          <Button onClick={read.reload}>{t("common.retry")}</Button>
        </>
      );
    }
    if (machine !== undefined) return null;
    if (feed.machines.length === 0 && feed.kind !== "ready") return <p className="nd-note">{t(feed.kind === "loading" ? "common.loading" : `${WORDS}.machinesUnread`)}</p>;
    return (
      <>
        <p>{t(online.length === 0 ? `${WORDS}.noMachine` : `${WORDS}.oldRuntime`)}</p>
        <p>
          <Link to={routePath("R19")}>{t(`${WORDS}.openMachines`)}</Link>
        </p>
        <p className="nd-note">{t(`${WORDS}.adminWorks`)}</p>
      </>
    );
  };
  const reason = reasonOf();
  return {
    action,
    step,
    toPortal: (setup, portal) => action.run("cloud_setups.cancel", {}, { ids: { project_id: projectId, cloud, setup_id: setup.setup_id } }, `${WORDS}.cancelled`, () => create(setup.machine_id, portal)),
    choice:
      usable.length < 2 ? null : (
        <SelectField label={t(`${WORDS}.machine`)} value={machine!.machine_id} options={usable.map(({ machine_id, name }) => ({ value: machine_id, label: name }))} disabled={action.busy || busy} onChange={select} />
      ),
    button: (
      <Button variant="primary" needsConnection={!io.online()} disabled={busy || action.busy || reason !== null} onClick={() => create(machine!.machine_id, null)}>
        {t(again ? `${WORDS}.again` : `${WORDS}.start`)}
      </Button>
    ),
    reason: reason === null ? null : <div data-part="cloud-auto-reason">{reason}</div>,
  };
}

/** 押した操作の結果と、送ってよいか決められなかったときに聞くダイアログ */
export function AutoNotes({ action, online }: { action: SettingsAction; online: boolean }) {
  return (
    <>
      <ActionNotes action={action} online={online} part="cloud-auto-note" />
      <AskDialog action={action} />
    </>
  );
}

// ---- 進めている準備 ----

type CardProps = { auto: AutoSetup; setup: CloudSetup; projectName: string; online: boolean };

/** 進めている準備の今の段 */
export function CloudSetupCard({ auto, setup, projectName, online }: CardProps) {
  const { t } = useI18n();
  const { action } = auto;
  const { cloud, state, machine_id } = setup;
  const box = useRef<HTMLElement>(null);
  // 押したボタンは次の段で消えるので、段が変わってフォーカスが外れたら、この枠へ移す
  useEffect(() => {
    if (document.activeElement === null || document.activeElement === document.body) box.current?.focus();
  }, [state]);
  const machine = useContext(SessionFeedContext).machines.find((row) => row.machine_id === machine_id);
  const props = { auto, setup, online, projectName };
  return (
    <section ref={box} tabIndex={-1} className="nd-cloud-setup" data-part="cloud-setup" data-state={state} aria-label={`${t(`screens.cloudFederation.clouds.${cloud}`)} ・ ${t(`${WORDS}.start`)}`}>
      {machine === undefined ? null : <p className="nd-note">{t(`${WORDS}.onMachine`, { name: machine.name })}</p>}
      {state === "requested" ? <WorkingNote label={t(`${WORDS}.requested`)} since={setup.created_at} /> : null}
      {state === "preparing" ? <WorkingNote label={t(`${WORDS}.preparing`)} since={setup.created_at} /> : null}
      {state === "waiting" ? <Login {...props} /> : null}
      {state === "choosing" ? <Target key={setup.setup_id} {...props} /> : null}
      {state === "confirming" && setup.check !== null ? <Confirm key={setup.check.revision} {...props} check={setup.check} /> : null}
      {state === "running" ? (
        <>
          <h4>{t(`${WORDS}.running`)}</h4>
          {setup.check === null ? null : <DetailList items={[accountItem(t, cloud, setup.check.account)]} />}
          <Steps setup={setup} />
          <p className="nd-note">{t(`${WORDS}.closable`)}</p>
        </>
      ) : null}
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={() => auto.step("cancel", setup, {}, `${WORDS}.cancelled`)}>
          {t("common.cancel")}
        </Button>
      </p>
      {/* 普通のログインを先に出し、会社のアクセスポータルは折りたたんで添える。待たずに替えられるよう、用意の間も出す */}
      {cloud === "aws" && setup.user_code === null && !setup.code_sent && (state === "requested" || state === "preparing" || state === "waiting") ? <PortalForm {...props} /> : null}
    </section>
  );
}

function Login({ auto, setup, online }: CardProps) {
  const { t } = useI18n();
  const { action } = auto;
  const { cloud, url, user_code, public_key, code_sent } = setup;
  const [code, setCode] = useState("");
  const [sealing, setSealing] = useState(false);
  const { follow, dialog } = useExternalLink();
  const { result: copied, copy } = useCopy(url ?? "");
  const name = t(`screens.cloudFederation.clouds.${cloud}`);
  const send = async () => {
    if (public_key === null) return;
    setSealing(true);
    try {
      const sealed = await sealCode(public_key, code.trim());
      setCode("");
      auto.step("code", setup, { sealed }, `${WORDS}.codeSent`);
    } finally {
      setSealing(false);
    }
  };
  if (code_sent) return <WorkingNote label={t(`${WORDS}.checking`)} />;
  return (
    <>
      <h4>{t(`${WORDS}.login`, { cloud: name })}</h4>
      <p>{t(user_code !== null ? `${WORDS}.loginPortal` : `${WORDS}.loginLead.${cloud}`)}</p>
      {user_code === null ? null : (
        <p className="nd-command" data-part="cloud-user-code">
          <code>{user_code}</code>
        </p>
      )}
      {url === null ? null : (
        <div className="nd-auth-actions">
          <Button variant="primary" onClick={() => follow(url)}>
            {t(`${WORDS}.openSite`, { cloud: name })}
          </Button>
          <Button onClick={copy}>{t(`${WORDS}.copyUrl`)}</Button>
        </div>
      )}
      {url === null ? null : (
        <p className="nd-note" data-part="cloud-login-url">
          {url}
        </p>
      )}
      <CopyResult result={copied} />
      {public_key === null ? (
        <WorkingNote label={t(`${WORDS}.waitingApproval`)} />
      ) : (
        <>
          <p>{t(`${WORDS}.pasteLead`, { cloud: name })}</p>
          <TextField label={t(`${WORDS}.code`)} value={code} onChange={setCode} secret={{ sending: sealing || action.busy }} />
          <p>
            <Button variant="primary" needsConnection={!online} disabled={action.busy || sealing || code.trim() === ""} onClick={() => void send()}>
              {t(`${WORDS}.next`)}
            </Button>
          </p>
        </>
      )}
      <p className="nd-note">{t(`${WORDS}.loginOnce`, { cloud: name })}</p>
      {dialog}
    </>
  );
}

function PortalForm({ auto, setup, online }: CardProps) {
  const { t } = useI18n();
  const [values, setValues] = useState<SsoValues>({ start_url: "", region: "" });
  const [errors, setErrors] = useState<ReturnType<typeof ssoErrors>>({});
  const { busy } = auto.action;
  const field = (of: keyof SsoValues) => <SsoField of={of} value={values[of]} onChange={(text) => setValues({ ...values, [of]: text })} errors={errors} busy={busy} />;
  const start = () => {
    const portal = { start_url: values.start_url.trim(), region: values.region.trim() };
    const found = ssoErrors(portal);
    setErrors(found);
    if (Object.keys(found).length === 0) auto.toPortal(setup, portal);
  };
  return (
    <details data-part="cloud-portal">
      <summary>{t(`${WORDS}.portal`)}</summary>
      <p className="nd-note">{t(`${WORDS}.portalLead`)}</p>
      {field("start_url")}
      {field("region")}
      <p>
        <Button needsConnection={!online} disabled={busy} onClick={start}>
          {t(`${WORDS}.portalStart`)}
        </Button>
      </p>
    </details>
  );
}

function Target({ auto, setup, online }: CardProps) {
  const { t } = useI18n();
  const [chosen, setChosen] = useState("");
  const { cloud, targets } = setup;
  const target = targets[Number(chosen)];
  if (setup.target !== null) return <WorkingNote label={t(`${WORDS}.looking`)} />;
  return (
    <>
      <h4>{t(`${WORDS}.target.${cloud}`)}</h4>
      <SelectField
        label={t(`${WORDS}.targetLabel.${cloud}`)}
        value={chosen}
        options={[
          { value: "", label: t(`${WORDS}.choose`) },
          ...targets.map(({ target_id, role, name }, index) => ({ value: String(index), label: [name, target_id, role].filter((text) => text !== null).join(" ・ ") })),
        ]}
        disabled={auto.action.busy}
        onChange={setChosen}
      />
      {setup.remaining_targets === 0 ? null : <p className="nd-note">{t(`${WORDS}.moreTargets`, { number: setup.remaining_targets })}</p>}
      <p>
        <Button
          variant="primary"
          needsConnection={!online}
          disabled={auto.action.busy || chosen === "" || target === undefined}
          onClick={() => target !== undefined && auto.step("target", setup, { target_id: target.target_id, role: target.role }, `${WORDS}.targetSent`)}
        >
          {t(`${WORDS}.next`)}
        </Button>
      </p>
    </>
  );
}

// 実行の前の確かめ。候補が 2 つ以上なら、選ぶまで進めない
function Confirm({ auto, setup, check, projectName, online }: CardProps & { check: NonNullable<CloudSetup["check"]> }) {
  const { t } = useI18n();
  const [chosen, setChosen] = useState<number | null>(null);
  const { cloud, signed_in_as } = setup;
  const isNew = check.candidates.length === 0;
  const picked = pickedOf(check, chosen);
  const confirm = () =>
    auto.step("confirm", setup, { revision: check.revision, candidate: picked === undefined ? null : { value: picked.value, service_account: picked.service_account } }, `${WORDS}.confirmed`);
  return (
    <div data-part="cloud-confirm">
      <h4>{t(`${WORDS}.confirmTitle`)}</h4>
      <DetailList
        items={[
          accountItem(t, cloud, check.account),
          ...(signed_in_as === null ? [] : [{ name: t(`${WORDS}.signedInAs`), value: signed_in_as }]),
          ...(isNew
            ? [
                { name: t(`${WORDS}.makes`), value: t(`${WORDS}.makesOf.${cloud}`) },
                { name: t(`${WORDS}.grants`), value: t(`${WORDS}.grantsOf.${cloud}`) },
              ]
            : []),
        ]}
      />
      {isNew ? null : <p>{t(`${WORDS}.existing`)}</p>}
      <CandidateChoice cloud={cloud} found={check} chosen={chosen} onChoose={setChosen} hiddenKey={`${WORDS}.hidden`} />
      <p data-part="cloud-reads-data">{t(`${WORDS}.readsData`, { project: projectName })}</p>
      <p>
        <Button variant="primary" needsConnection={!online} disabled={auto.action.busy || (!isNew && picked === undefined)} onClick={confirm}>
          {t(`${WORDS}.confirm`)}
        </Button>
      </p>
    </div>
  );
}

// 実行の段の並び
const STEPS: Readonly<Record<CloudName, readonly Step[]>> = {
  aws: ["look", "provider", "role", "permission", "save"],
  gcp: ["look", "services", "pool", "provider", "permission", "save"],
};
type Mark = "done" | "now" | "stopped" | "next";
const MARKS: Readonly<Record<Mark, Tone>> = { done: "done", now: "running", stopped: "failed", next: "pending" };

/** 実行の段ごとの様子。既にあるものを使うときは、作る段を並べず、足りない分を足した段だけを出す */
function Steps({ setup }: { setup: CloudSetup }) {
  const { t } = useI18n();
  const now = setup.step ?? "look";
  const usesExisting = (setup.check?.candidates.length ?? 0) > 0;
  const steps = STEPS[setup.cloud].filter((step) => !usesExisting || step === "look" || step === "save" || step === now);
  const at = steps.indexOf(now);
  const markOf = (index: number): Mark => (index < at ? "done" : index > at ? "next" : setup.state === "failed" ? "stopped" : "now");
  return (
    <ol className="nd-cloud-steps" data-part="cloud-steps">
      {steps.map((step, index) => (
        <li key={step} data-step={step} data-mark={markOf(index)}>
          <StatusBadge tone={MARKS[markOf(index)]} labelKey={`${WORDS}.marks.${markOf(index)}`} /> {t(`${WORDS}.steps.${step}`)}
        </li>
      ))}
    </ol>
  );
}

// ---- 終わった準備 ----

/** 止まった準備の理由と次にすること。ボタンは呼び手が下に並べる */
export function CloudSetupFailed({ setup }: { setup: CloudSetup }) {
  const { t } = useI18n();
  const problem = setup.problem ?? "other";
  const { missing_permissions: missing, check, cloud } = setup;
  return (
    <div className="nd-cloud-setup" data-part="cloud-setup-failed" data-problem={problem} role="alert">
      <h4>{t(`${WORDS}.problems.${problem}.reason`)}</h4>
      {check === null ? null : <DetailList items={[accountItem(t, cloud, check.account)]} />}
      {setup.step === null ? null : <Steps setup={setup} />}
      {problem !== "denied" ? null : missing.length === 0 ? <p>{t(`${WORDS}.missingUnknown`)}</p> : <p data-part="cloud-missing">{t(`${WORDS}.missing`, { permissions: missing.join(", ") })}</p>}
      <p>{t(`${WORDS}.problems.${problem}.next`)}</p>
    </div>
  );
}

/** 保存した結果と「元に戻す」。値は、呼び手が設定済みの値として出す */
export function CloudSetupSaved({ setup, saved, online, busy, onUndo }: { setup: CloudSetup; saved: NonNullable<CloudSetup["saved"]>; online: boolean; busy: boolean; onUndo: () => void }) {
  const { t } = useI18n();
  return (
    <div className="nd-cloud-setup" data-part="cloud-setup-saved">
      <p role="status">{t(saved.created ? `${WORDS}.savedNew` : `${WORDS}.savedExisting`)}</p>
      <CandidateView cloud={setup.cloud} candidate={saved} />
      {saved.hidden ? <p data-part="cloud-hidden">{t(`${WORDS}.hidden`)}</p> : null}
      <p>
        <Button needsConnection={!online} disabled={busy} onClick={onUndo}>
          {t("instantSave.undo")}
        </Button>
      </p>
    </div>
  );
}
