import { CLOUD_ENV_NAMES, type CloudName } from "@nd-factory/contracts/cloud-federation";
import type { AccountGroupRef, SessionAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import type { ItemOf } from "@nd-factory/contracts/operation";
import type { ListRow, OpNamed, RouteReply } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { FormDialog } from "../../ui/form-dialog.tsx";
import { groupNameOf, groupToAsk } from "../shared/account-groups.ts";
import { SessionFeedContext } from "./session-feed.ts";

// 始める・再開するセッションに渡すシークレットとクラウドの 1 時間の証明の一覧と選択（docs/nd-factory/detail/secrets.md の「始めるとき」「渡し方」）。
// 値は読めないので、名前と置き場だけを出す。選んだものは、シークレットの ID とクラウドの名前を 1 つの集合に持つ（ID は sec_ で始まり、名前と重ならない）

type SecretRow = ListRow<"session_secrets.list">;
type CloudRow = ListRow<"session_clouds.list">;
type SecretsClient = { call<N extends "session_secrets.list" | "session_clouds.list">(name: N, items: readonly [ItemOf<OpNamed<N>>]): Promise<RouteReply<N>> };
/** 読めた一覧。読めなければ unread */
type ReadSecrets = readonly SecretRow[] | "unread";
type ReadClouds = readonly CloudRow[] | "unread";
type Offer = { readonly secrets: ReadSecrets; readonly clouds: ReadClouds };
type Place = { readonly project_id: string; readonly repository: string };
/** 読む一覧の場所。account_group は使うアカウントグループ、mission はミッションのセッションに渡るもの（クラウドの証明は渡らない） */
type OfferPlace = Place & { readonly account_group?: AccountGroupRef | undefined; readonly mission?: true | undefined };
type Values = { secret_ids?: string[]; clouds?: CloudName[] };
const NOTHING: Offer = { secrets: [], clouds: [] };

const HOLDER_KEYS: Record<SecretRow["holder"], MessageKey> = { user: "local.start.secrets.holders.user", project: "local.start.secrets.holders.project", team: "local.start.secrets.holders.team" };

async function readSecrets(client: SecretsClient, { project_id, repository, account_group, mission }: OfferPlace): Promise<ReadSecrets> {
  const reply = await client.call("session_secrets.list", [{ project_id, repository, ...(account_group === undefined ? {} : { account_group }), ...(mission === undefined ? {} : { mission }) }]).catch(() => null);
  const first = reply?.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
  return first?.ok === true ? (first.items ?? []) : "unread";
}

async function readClouds(client: SecretsClient, { project_id, repository }: Place): Promise<ReadClouds> {
  const reply = await client.call("session_clouds.list", [{ project_id, repository }]).catch(() => null);
  const first = reply?.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
  return first?.ok === true ? (first.items ?? []) : "unread";
}

const readOffer = async (client: SecretsClient, place: OfferPlace): Promise<Offer> => {
  const [secrets, clouds] = await Promise.all([readSecrets(client, place), place.mission === true ? [] : readClouds(client, place)]);
  return { secrets, clouds };
};

/** 選ぶものがあるか（「開始時に選んだ回だけ渡す」もの。docs/nd-factory/fewer-actions.md の S6）。読めない一覧には選ぶものが無い */
const hasChoices = ({ secrets, clouds }: Offer): boolean =>
  (secrets !== "unread" && secrets.some((s) => s.has_value && s.delivery === "ask")) || (clouds !== "unread" && clouds.some((c) => c.delivery === "ask"));

/** 渡すシークレット。フロントで「渡す」と出したものと、選んだもの */
const givenSecrets = (secrets: ReadSecrets, asked: ReadonlySet<string>): SecretRow[] => (secrets === "unread" ? [] : secrets.filter((s) => s.has_value && (s.delivery === "always" || asked.has(s.secret_id))));

/** 送る secret_ids と clouds。フロントで「渡す」と出したものと、選んだもの。一覧を読めないか、当たるものが無ければ省き、サービスの既定（非公開のリポジトリの「いつも渡す」）に任せる */
function offerValues({ secrets, clouds }: Offer, asked: ReadonlySet<string>): Values {
  return {
    ...(secrets === "unread" || secrets.length === 0 ? {} : { secret_ids: givenSecrets(secrets, asked).map((s) => s.secret_id) }),
    ...(clouds === "unread" || clouds.length === 0 ? {} : { clouds: clouds.filter((c) => c.delivery === "always" || asked.has(c.cloud)).map((c) => c.cloud) }),
  };
}

/** 渡すシークレットに、そのクラウドの連携と同じ名前があるか。あれば、シークレットを優先して証明を渡さない */
const preferredSecret = (cloud: CloudName, given: readonly Pick<SecretRow, "name">[]): boolean => given.some((s) => CLOUD_ENV_NAMES[cloud].includes(s.name));

/** 選んだシークレットとクラウド。key は、選んだときのプロジェクトとリポジトリとアカウントグループ */
export type AskedSecrets = { readonly key: string; readonly ids: ReadonlySet<string> };

type Choice = {
  /** まだ読んでいる */
  readonly reading: boolean;
  readonly values: Values;
  readonly asked: AskedSecrets;
  readonly part: ReactNode;
};

type SecretChoiceOptions = { readonly online: boolean; readonly cloudTokens?: boolean; readonly initial?: AskedSecrets | undefined };

/** 選んだ所に渡るシークレットとクラウドを読み、選ぶ欄を作る。place が null か、リポジトリが空なら読まない。cloudTokens は、選んだマシンの nd ランタイムが証明を受け取れるか。initial は、同じプロジェクトとリポジトリで初めに選んでおくもの */
export function useSecretChoice(client: SecretsClient, place: OfferPlace | null, { online, cloudTokens = true, initial }: SecretChoiceOptions): Choice {
  const key = place === null || place.repository === "" || !online ? "" : [place.project_id, place.repository, place.account_group ?? "", place.mission === true ? "mission" : ""].join(" ").trimEnd();
  const [read, setRead] = useState<{ key: string; offer: Offer }>({ key: "", offer: NOTHING });
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (key === "") return;
    let alive = true;
    setAsked(initial?.key === key ? initial.ids : new Set());
    const [project_id = "", repository = "", group = "", mission] = key.split(" ");
    void readOffer(client, { project_id, repository, ...(group === "" ? {} : { account_group: group as AccountGroupRef }), ...(mission === undefined ? {} : { mission: true }) }).then((offer) => alive && setRead({ key, offer }));
    return () => {
      alive = false;
    };
  }, [client, key, initial]);
  const reading = key !== "" && read.key !== key;
  const offer = read.key === key ? read.offer : NOTHING;
  return {
    reading,
    values: offerValues(offer, asked),
    asked: { key, ids: asked },
    part: (
      <>
        <SecretChoices secrets={offer.secrets} asked={asked} onAsk={setAsked} marksShared={place?.account_group !== undefined} />
        <CloudChoices offer={offer} asked={asked} onAsk={setAsked} cloudTokens={cloudTokens} />
      </>
    ),
  };
}

type ChoicesProps = { secrets: ReadSecrets; asked: ReadonlySet<string>; onAsk: (asked: ReadonlySet<string>) => void };
const toggled = (asked: ReadonlySet<string>, id: string): ReadonlySet<string> => new Set(asked.has(id) ? [...asked].filter((a) => a !== id) : [...asked, id]);

/** 渡る名前と置き場・選ぶもの・値の無い名前。marksShared は、「どのグループでも使う」ものに印を付けるか（2 つ以上の人だけ）。当たるものが無ければ何も出さない */
function SecretChoices({ secrets, asked, onAsk, marksShared }: ChoicesProps & { marksShared: boolean }) {
  const { t } = useI18n();
  if (secrets === "unread") {
    return (
      <p className="nd-note" data-part="secrets-unread">
        {t("local.start.secrets.unread")}
      </p>
    );
  }
  if (secrets.length === 0) return null;
  const given = secrets.filter((s) => s.has_value && s.delivery === "always");
  const choices = secrets.filter((s) => s.has_value && s.delivery === "ask");
  const missing = secrets.filter((s) => !s.has_value);
  const toggle = (id: string) => onAsk(toggled(asked, id));
  const label = (s: SecretRow) => [s.name, t(HOLDER_KEYS[s.holder]), ...(marksShared && s.any_group === true ? [t("screens.accountGroups.any")] : [])].join(" ・ ");
  return (
    <section data-part="secrets" aria-label={t("local.start.secrets.title")}>
      <h3>{t("local.start.secrets.title")}</h3>
      {given.length === 0 ? null : (
        <ul data-part="secrets-given">
          {given.map((s) => (
            <li key={s.secret_id}>{label(s)}</li>
          ))}
        </ul>
      )}
      {choices.length === 0 ? null : (
        <fieldset className="nd-field" data-part="secrets-ask">
          <legend>{t("local.start.secrets.ask")}</legend>
          {choices.map((s) => (
            <label key={s.secret_id}>
              <input type="checkbox" checked={asked.has(s.secret_id)} onChange={() => toggle(s.secret_id)} />
              {label(s)}
            </label>
          ))}
        </fieldset>
      )}
      {given.length + choices.length === 0 ? null : <p className="nd-note" data-part="secrets-risk">{t("local.start.secrets.risk")}</p>}
      {missing.length === 0 ? null : (
        <p className="nd-note" data-part="secrets-missing">
          {t("local.start.secrets.missing", { names: missing.map((s) => s.name).join("、") })}
        </p>
      )}
    </section>
  );
}

type CloudChoicesProps = { offer: Offer; asked: ReadonlySet<string>; onAsk: (asked: ReadonlySet<string>) => void; cloudTokens: boolean };

/** 証明を渡すクラウド・選ぶもの・シークレットを優先するもの・受け取れない nd ランタイムの案内。設定のあるクラウドが無ければ何も出さない */
function CloudChoices({ offer: { secrets, clouds }, asked, onAsk, cloudTokens }: CloudChoicesProps) {
  const { t } = useI18n();
  if (clouds === "unread") {
    return (
      <p className="nd-note" data-part="clouds-unread">
        {t("local.start.clouds.unread")}
      </p>
    );
  }
  if (clouds.length === 0) return null;
  const name = (cloud: CloudName) => t(`screens.cloudFederation.clouds.${cloud}`);
  const given = clouds.filter((c) => c.delivery === "always");
  const choices = clouds.filter((c) => c.delivery === "ask");
  const preferred = clouds.filter((c) => (c.delivery === "always" || asked.has(c.cloud)) && preferredSecret(c.cloud, givenSecrets(secrets, asked)));
  return (
    <section data-part="clouds" aria-label={t("local.start.clouds.title")}>
      <h3>{t("local.start.clouds.title")}</h3>
      {given.length === 0 ? null : (
        <ul data-part="clouds-given">
          {given.map((c) => (
            <li key={c.cloud}>{name(c.cloud)}</li>
          ))}
        </ul>
      )}
      {choices.length === 0 ? null : (
        <fieldset className="nd-field" data-part="clouds-ask">
          <legend>{t("local.start.clouds.ask")}</legend>
          {choices.map((c) => (
            <label key={c.cloud}>
              <input type="checkbox" checked={asked.has(c.cloud)} onChange={() => onAsk(toggled(asked, c.cloud))} />
              {name(c.cloud)}
            </label>
          ))}
        </fieldset>
      )}
      {preferred.map((c) => (
        <p key={c.cloud} className="nd-note" data-part="clouds-preferred">
          {t("local.start.clouds.preferred", { cloud: name(c.cloud) })}
        </p>
      ))}
      <p className="nd-note" data-part="clouds-risk">
        {t("local.start.clouds.risk")}
      </p>
      {cloudTokens ? null : (
        <p className="nd-note" data-part="clouds-outdated">
          {t("local.start.clouds.outdated")}
        </p>
      )}
    </section>
  );
}

/** 部品が描かれている間だけ真の印。読み終えるのを待つ口が、外した部品へ書かないために見る */
function useAlive(): { readonly current: boolean } {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

/** セッションが使っているアカウントグループ。一覧の行のまま受ける */
type UsedGroup = { readonly account_group?: SessionAccountGroupRef | undefined };

/** 再開するセッション。secret_ids と clouds は、前に渡したもの */
type ResumePlace = Place & UsedGroup & { readonly consultation: object | null; readonly secret_ids?: readonly string[] | undefined; readonly clouds?: readonly CloudName[] | undefined };
type Resume = {
  /** 渡るシークレットを読んでいる */
  readonly reading: boolean;
  readonly press: (container: ResumePlace) => void;
  readonly dialog: ReactNode;
};

/** 再開の口。選ぶもの（「開始時に選んだ回だけ渡す」もの）があるときだけ、渡るものを出し、前に渡したものを選んだ状態で選ばせる。無いか、アカウントのシークレットがすべて渡り選ぶものの無いミッションのセッションなら、そのまま再開する */
export function useResume(client: SecretsClient, send: (values: Values) => void): Resume {
  const { t } = useI18n();
  const [reading, setReading] = useState(false);
  const { accountGroups } = useContext(SessionFeedContext);
  const [asking, setAsking] = useState<(Offer & UsedGroup) | null>(null);
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const alive = useAlive();
  const press = ({ consultation, secret_ids = [], clouds = [], account_group, project_id, repository }: ResumePlace) => {
    if (consultation !== null) return send({});
    setReading(true);
    void readOffer(client, { project_id, repository, account_group: groupToAsk(accountGroups, account_group) }).then((offer) => {
      if (!alive.current) return;
      setReading(false);
      if (!hasChoices(offer)) return send(offerValues(offer, new Set()));
      // 一覧に無いか値の無いものは、残っていても offerValues が送らない
      setAsked(new Set([...secret_ids, ...clouds]));
      setAsking({ ...offer, account_group });
    });
  };
  const confirm = () => {
    if (asking === null) return;
    setAsking(null);
    send(offerValues(asking, asked));
  };
  const group = groupNameOf(accountGroups, asking?.account_group, t);
  const dialog =
    asking === null ? null : (
      <FormDialog open title={t("local.start.secrets.resumeTitle")} body={t("local.start.secrets.resumeBody")} confirmLabel={t("local.control.resume")} onConfirm={confirm} onClose={() => setAsking(null)}>
        {group === null ? null : <p data-part="resume-group">{t("screens.accountGroups.resume", { group })}</p>}
        <SecretChoices secrets={asking.secrets} asked={asked} onAsk={setAsked} marksShared={group !== null} />
        <CloudChoices offer={asking} asked={asked} onAsk={setAsked} cloudTokens />
      </FormDialog>
    );
  return { reading, press, dialog };
}

type GivePlace = Place & UsedGroup & { readonly secret_ids?: readonly string[] | undefined; readonly live_secrets?: true | undefined };
type Give = {
  /** 渡せるシークレットを読んでいる */
  readonly reading: boolean;
  readonly press: (container: GivePlace) => void;
  readonly dialog: ReactNode;
};

/** 読めた一覧のうち、値があってまだ渡していないもの。読めなければ unread */
const notGiven = (secrets: ReadSecrets, given: readonly string[]): ReadSecrets => (secrets === "unread" ? secrets : secrets.filter((s) => s.has_value && !given.includes(s.secret_id)));

/** 動いているセッションへシークレットを後から渡す口（docs/nd-factory/detail/secrets.md の「動いているセッションへ後から渡す」の「フロント」）。
 *  始めるページと同じ一覧を読み、まだ渡していないものを選ばせる。候補が 1 件なら選んでおく。「いつも渡す」も、ここでは選んだものだけを渡す */
// restart は、後から渡したものが再開まで届かないセッションで、ダイアログから再起動を始める口（session-containers.md の「再起動」）
export function useGive(client: SecretsClient, send: (secretIds: string[]) => void, restart?: () => void): Give {
  const { t } = useI18n();
  const [reading, setReading] = useState(false);
  const { accountGroups } = useContext(SessionFeedContext);
  const [offer, setOffer] = useState<{ readonly secrets: ReadSecrets; readonly live: boolean } | null>(null);
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const alive = useAlive();
  const press = ({ secret_ids = [], live_secrets, account_group, project_id, repository }: GivePlace) => {
    setReading(true);
    void readSecrets(client, { project_id, repository, account_group: groupToAsk(accountGroups, account_group) }).then((secrets) => {
      if (!alive.current) return;
      setReading(false);
      const offered = notGiven(secrets, secret_ids);
      // 候補が 1 件なら選んでおく。渡すと取り戻せないので、名前を見せて「渡す」を押す手は残す（fewer-actions.md の S4）
      setAsked(new Set(offered !== "unread" && offered.length === 1 ? [offered[0]!.secret_id] : []));
      setOffer({ secrets: offered, live: live_secrets === true });
    });
  };
  const confirm = () => {
    if (offer === null || offer.secrets === "unread") return;
    setOffer(null);
    send(offer.secrets.filter((s) => asked.has(s.secret_id)).map((s) => s.secret_id));
  };
  const dialog =
    offer === null ? null : (
      <FormDialog open title={t("local.give.title")} body={t("local.give.body")} confirmLabel={t("local.give.action")} confirmDisabled={asked.size === 0} onConfirm={confirm} onClose={() => setOffer(null)}>
        <GiveChoices secrets={offer.secrets} asked={asked} onAsk={setAsked} />
        {offer.live ? null : (
          <p className="nd-note" data-part="give-resume">
            {t("local.give.resumeNeeded")}{" "}
            {restart === undefined ? null : (
              <Button
                data-control="restart"
                onClick={() => {
                  setOffer(null);
                  restart();
                }}
              >
                {t("local.control.restart")}
              </Button>
            )}
          </p>
        )}
      </FormDialog>
    );
  return { reading, press, dialog };
}

/** 渡せるものを選ぶ欄。読めなければその旨を、渡せるものが無ければ無いことを出す */
function GiveChoices({ secrets, asked, onAsk }: ChoicesProps) {
  const { t } = useI18n();
  if (secrets === "unread") {
    return (
      <p role="alert" data-part="give-unread">
        {t("local.give.unread")}
      </p>
    );
  }
  if (secrets.length === 0) {
    return (
      <p className="nd-note" data-part="give-none">
        {t("local.give.none")}
      </p>
    );
  }
  return (
    <>
      <fieldset className="nd-field" data-part="give-ask">
        <legend>{t("local.give.ask")}</legend>
        {secrets.map((s) => (
          <label key={s.secret_id}>
            <input type="checkbox" checked={asked.has(s.secret_id)} onChange={() => onAsk(toggled(asked, s.secret_id))} />
            {`${s.name} ・ ${t(HOLDER_KEYS[s.holder])}`}
          </label>
        ))}
      </fieldset>
      <p className="nd-note" data-part="give-risk">
        {t("local.start.secrets.risk")}
      </p>
    </>
  );
}
