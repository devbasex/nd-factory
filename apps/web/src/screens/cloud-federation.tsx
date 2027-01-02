import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import type { SetupCandidate } from "@nd-factory/contracts/cloud-setup";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { CloudAdminRequest } from "./cloud-admin-request.tsx";
import { AutoNotes, type CloudSetup, CloudSetupCard, CloudSetupFailed, CloudSetupSaved, isOpenSetup, useAutoSetup, useCloudSetups } from "./cloud-auto-setup.tsx";
import type { Project, ProjectItemProps } from "./project-item.ts";
import { type Change, type InstantSave, SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import { valueOf } from "./shared/read.ts";

// プロジェクトの設定の項目「クラウドの連携」の中身（docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）。クラウドごとに決め、消せる。
// 保存と「元に戻す」は共通の部品（shared/instant-save.tsx）を使い、結果をそのクラウドの欄のすぐ下に出す。
// 値を直に入れる欄は置かず、「自動設定」（cloud-auto-setup.tsx。フィーチャートグル cloud_setup が On のとき）か「管理者に頼む」（cloud-admin-request.tsx）の結果から入れる。決めるのは持ち主だけで、メンバーには値だけを出す。連携を使わない設置では、呼び手が行ごと出さない

type Federation = NonNullable<Project["cloud_federation"]>;
type Delivery = NonNullable<Federation["aws"]>["delivery"];
// 変えるもの。2 つのクラウドの設定は、プロジェクトの 1 つの版を条件に変える
type Clouds = Pick<Federation, CloudName>;
type State = Clouds & { version: number };
// 設定の項目の名前と、保存済みの値
type Field = { readonly name: "role_arn" | "provider" | "service_account"; readonly saved: string };

const OP = "cloud_federations.update";
const DELIVERIES: readonly { value: Delivery; key: MessageKey }[] = [
  { value: "always", key: "screens.secrets.deliveries.always" },
  { value: "ask", key: "screens.secrets.deliveries.ask" },
];

const FIELDS: Readonly<Record<CloudName, (clouds: Clouds) => readonly Field[]>> = {
  aws: ({ aws }) => [{ name: "role_arn", saved: aws?.role_arn ?? "" }],
  gcp: ({ gcp }) => [
    { name: "provider", saved: gcp?.provider ?? "" },
    { name: "service_account", saved: gcp?.service_account ?? "" },
  ],
};

// クラウドの設定を送る形。設定が無ければ、項目をすべて null にして消す
const valuesOf = (cloud: CloudName, clouds: Clouds) => ({
  cloud,
  ...Object.fromEntries(FIELDS[cloud](clouds).map(({ name, saved }) => [name, saved === "" ? null : saved])),
  delivery: clouds[cloud]?.delivery ?? "always",
});
const settingKey = (cloud: CloudName, clouds: Clouds): string => JSON.stringify(valuesOf(cloud, clouds));

type CloudProps = ProjectItemProps & { federation: Federation; cloud: CloudName; save: InstantSave<State> };
type SetupsRead = ReturnType<typeof useCloudSetups>;

// 始めた時か保存した時の値と、今の設定が同じか
const isSetTo = (setting: Clouds[CloudName], value: NonNullable<CloudSetup["before"]> | null): boolean => {
  if (setting === null || value === null) return setting === value;
  if ("role_arn" in value) return "role_arn" in setting && setting.role_arn === value.role_arn;
  return "provider" in setting && setting.provider === value.provider && (setting.service_account ?? null) === value.service_account;
};
const savedValue = ({ cloud, saved }: CloudSetup): CloudSetup["before"] =>
  saved === null ? null : cloud === "aws" ? { role_arn: saved.value } : { provider: saved.value, service_account: saved.service_account };

/** 出す結果。終わった後に連携がほかで変わっていれば出さない。始めた後に変わったことが理由の失敗は出す */
function endOf(setup: CloudSetup | null, setting: Clouds[CloudName]): "failed" | "saved" | null {
  if (setup?.state === "failed") return setup.problem === "setting_changed" || isSetTo(setting, setup.before) ? "failed" : null;
  return setup?.state === "saved" && setup.saved !== null && isSetTo(setting, savedValue(setup)) ? "saved" : null;
}

/** setups は、自動設定を使えるときだけ渡す */
function CloudForm({ project, federation, cloud, save, action, client, io, read, setups }: CloudProps & { setups: SetupsRead | null }) {
  const { t } = useI18n();
  const online = io.online();
  const target = project.project_id;
  const setting = federation[cloud];
  const saving = save.saving(target, cloud);
  const isAuto = setups !== null;
  const setup = (setups === null ? null : valueOf(setups))?.setups.find((row) => row.cloud === cloud) ?? null;
  const end = endOf(setup, setting);
  const auto = useAutoSetup({ client, io, projectId: target, cloud, read: setups, busy: action.busy || saving, again: end === "failed" });
  // 「自動設定」が無いときは、まだ設定していないクラウドの「管理者に頼む」を開いておく（fewer-actions.md の T6）。押したら、押したとおりにする
  const [asked, setAsking] = useState<boolean | null>(null);
  const asking = asked ?? (!isAuto && project.cloud_federation?.[cloud] == null);
  // 設定済みのクラウドで、2 つの道のボタンを出しているか。止まった後は、やり直せるように出しておく
  const [redone, setRedoing] = useState<boolean | null>(null);
  const redoing = redone ?? end === "failed";
  const toggle = useRef<HTMLButtonElement>(null);

  // 段が変わったら、前に押したことの知らせを消す。断られた理由は残す
  const { note, setNote } = auto.action;
  useEffect(() => {
    if (note?.alert === false) setNote(null);
  }, [setup?.setup_id, setup?.state]);
  // 保存は PC の結果を受けたサーバーが行うので、保存されたら設定を 1 回読み直す
  const settled = useRef<string | null>(null);
  useEffect(() => {
    if (setup?.state !== "saved" || settled.current === setup.setup_id) return;
    settled.current = setup.setup_id;
    setRedoing(null);
    if (end !== "saved") read.reload();
  }, [setup, end, read]);

  const press = (next: Clouds[CloudName], rest: Pick<Change<State>, "done" | "onSaved">) => {
    // 前の結果を消し、「元に戻す」を最後の 1 つだけにする
    action.setNote(null);
    save.press({
      target,
      part: cloud,
      next: (state) => ({ ...state, [cloud]: next }),
      call: (after, base) => ({ op: OP, values: valuesOf(cloud, after), ids: { project_id: target }, check: { version: base.version } }),
      landed: (now, after) => settingKey(cloud, now) === settingKey(cloud, after),
      undo: { done: "screens.cloudFederation.undone" },
      ...(toggle.current === null ? {} : { origin: toggle.current }),
      ...rest,
    });
  };
  const saved = "screens.cloudFederation.saved";
  // 渡すときは、今の設定があればそのまま、無ければ「いつも渡す」にする
  const take = ({ value, service_account }: SetupCandidate) => {
    const delivery = setting?.delivery ?? "always";
    // 保存すると貼り付けの欄は閉じるので、残るボタンへフォーカスを移す。断られたら、貼り付けた文字を残す
    toggle.current?.focus();
    setAsking(true);
    press(cloud === "aws" ? { role_arn: value, delivery } : { provider: value, service_account, delivery }, {
      done: saved,
      onSaved: () => {
        setAsking(null);
        setRedoing(null);
      },
    });
  };
  const remove = () => {
    // 押したボタンは消えるので、残るボタンへフォーカスを移す
    toggle.current?.focus();
    press(null, { done: "screens.cloudFederation.removed" });
  };
  // 自動設定の前の値に戻す。「渡すとき」は今の値のまま
  const undo = () => {
    const before = setup?.before ?? null;
    toggle.current?.focus();
    press(before === null ? null : { ...before, delivery: setting?.delivery ?? "always" }, { done: "screens.cloudFederation.undone" });
  };

  const notes = <AutoNotes action={auto.action} online={online} />;
  if (setup !== null && isOpenSetup(setup)) {
    return (
      <>
        {setting === null ? null : <CloudValues {...{ federation, cloud }} />}
        {notes}
        <CloudSetupCard key={setup.setup_id} {...{ auto, setup, online }} projectName={project.name} />
      </>
    );
  }
  const isRedo = isAuto && setting !== null;
  const ways = isAuto && (setting === null || redoing);
  return (
    <>
      <CloudValues {...{ federation, cloud }} withDelivery={false} />
      {setting === null ? null : (
        <SelectField
          label={t("fields.cloud_federations_update.delivery.label")}
          value={setting.delivery}
          options={DELIVERIES.map(({ value, key }) => ({ value, label: t(key) }))}
          disabled={!online || action.busy || saving}
          onChange={(delivery) => press({ ...setting, delivery: delivery as Delivery }, { done: saved })}
        />
      )}
      {notes}
      {setup !== null && end === "failed" ? <CloudSetupFailed setup={setup} /> : null}
      {setup !== null && setup.saved !== null && end === "saved" ? <CloudSetupSaved {...{ setup, online }} saved={setup.saved} busy={action.busy || saving} onUndo={undo} /> : null}
      {ways ? (
        <>
          <p className="nd-note">{t("screens.cloudFederation.auto.lead")}</p>
          {auto.choice}
        </>
      ) : null}
      <p className="nd-cloud-ways">
        {isAuto && setting === null ? auto.button : null}
        {/* 保存の前後で同じボタンのまま残し、フォーカスを外さない */}
        <Button ref={toggle} aria-expanded={isRedo ? redoing : asking} onClick={() => (isRedo ? setRedoing(!redoing) : setAsking(!asking))}>
          {t(isRedo ? "screens.cloudFederation.auto.redo" : setting === null ? "screens.cloudFederation.admin.open" : "screens.cloudFederation.admin.reopen")}
        </Button>
        {setting === null ? null : (
          <Button needsConnection={!online} disabled={action.busy || saving} onClick={remove}>
            {t("screens.cloudFederation.remove")}
          </Button>
        )}
      </p>
      {isRedo && redoing ? (
        <p className="nd-cloud-ways" data-part="cloud-ways">
          {auto.button}
          <Button aria-expanded={asking} onClick={() => setAsking(!asking)}>
            {t("screens.cloudFederation.admin.open")}
          </Button>
        </p>
      ) : null}
      {ways ? auto.reason : null}
      {asking ? <CloudAdminRequest projectName={project.name} trust={federation} {...{ cloud, online }} busy={action.busy || saving} onSave={take} /> : null}
      <SaveResult save={save} target={target} part={cloud} online={online} />
    </>
  );
}

// 自分が始めた準備を読んで、2 つのクラウドの欄へ渡す
function AutoForms(props: Omit<CloudProps, "cloud">) {
  const setups = useCloudSetups(props.client, props.io, props.project.project_id);
  return <CloudParts {...props} setups={setups} />;
}

function CloudParts({ setups, ...props }: Omit<CloudProps, "cloud"> & { setups: SetupsRead | null }) {
  const { t } = useI18n();
  const { federation, owner } = props;
  return (["aws", "gcp"] as const).map((cloud) => (
    <div key={cloud} data-cloud={cloud} data-save-part={cloud}>
      <h3>{t(`screens.cloudFederation.clouds.${cloud}`)}</h3>
      {owner ? <CloudForm {...props} {...{ cloud, setups }} /> : <CloudValues {...{ federation, cloud }} />}
    </div>
  ));
}

function CloudValues({ federation, cloud, withDelivery = true }: { federation: Federation; cloud: CloudName; withDelivery?: boolean }): ReactNode {
  const { t } = useI18n();
  const setting = federation[cloud];
  if (setting === null) return <p>{t("screens.cloudFederation.none")}</p>;
  const delivery = DELIVERIES.find(({ value }) => value === setting.delivery)!;
  return (
    <DetailList
      items={[
        ...FIELDS[cloud](federation)
          .filter(({ saved }) => saved !== "")
          .map(({ name, saved }) => ({ name: t(`fields.cloud_federations_update.${name}.label`), value: saved })),
        ...(withDelivery ? [{ name: t("fields.cloud_federations_update.delivery.label"), value: t(delivery.key) }] : []),
      ]}
    />
  );
}

/** open は、この項目を開いているか */
export function CloudFederationSection({ open, ...props }: Omit<CloudProps, "cloud" | "save"> & { open: boolean }) {
  const { t } = useI18n();
  const { project, owner, action, client, io, returnTo, read } = props;
  // 「管理者に頼む」はトグルに入れない
  const isAuto = useContext(FeatureFlagsContext).get("cloud_setup") === true && owner;
  const save = useInstantSave<State, "R28">(client, io, {
    returnTo,
    routeProjectId: project.project_id,
    read,
    stateOf: () => ({ aws: props.federation.aws, gcp: props.federation.gcp, version: project.version }),
    versionOf: ({ version }) => version,
    confirmed: ({ version }, after) => ({ ...after, version: version as number }),
  });
  // 結果は、項目を閉じるか、ページのほかの項目を変えるまで残す
  useEffect(() => save.clear(), [open]);
  useEffect(() => {
    if (action.busy) save.clear();
  }, [action.busy]);
  const { aws, gcp } = save.shown(project.project_id) ?? props.federation;
  const federation = { ...props.federation, aws, gcp };
  return (
    <section aria-label={t("screens.cloudFederation.title")} data-section="cloud-federation">
      <p className="nd-note">{t("screens.cloudFederation.lead")}</p>
      <p className="nd-note">{t("screens.cloudFederation.risk")}</p>
      {isAuto ? <AutoForms {...props} {...{ federation, save }} /> : <CloudParts {...props} {...{ federation, save }} setups={null} />}
      {owner ? <p className="nd-note">{t("screens.cloudFederation.removeNote")}</p> : null}
    </section>
  );
}
