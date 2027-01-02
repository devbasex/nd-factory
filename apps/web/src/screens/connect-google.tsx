import { connectorsOn } from "@nd-factory/contracts/connectors";
import type { HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { type ConnectorReturn, returnedGroup, saveConnectorFlow, takeConnectorReturn } from "../app/connector-flow.ts";
import type { ListRow, OneItem, RouteClient, RouteScreenProps, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { connectGooglePath, routePath, teamConnectorsPath, titleKeyOf } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { type AccountGroup, placesOf } from "./shared/account-groups.ts";
import { type ReadSpec, rowsOf, type ScreenReadView, useScreenRead, valueOf } from "./shared/read.ts";
import { useWriter } from "./shared/use-writer.ts";
import type { WriteOutcome } from "./shared/write.ts";
import { Unread } from "./work/work-notes.tsx";

// R31 Google につなぐページ（docs/nd-factory/google-connection.md の「つなぐ流れ」「様子」）。会話に出た URL から開き、ボタンを挟まずに Google の許可のページへ移り、戻りの結果も出す。
// 使えるかと自分のチームかを先に確かめ、違えば、ほかを読まずに「見つからない」だけを出す

const GOOGLE = "google_workspace";

type Client = RouteClient<"R31">;
type Team = ListRow<"teams.list">;
type Connection = ListRow<"connections.list">;
type Flags = OneItem<"feature_flags.get">["flags"];
type Entry = { readonly flags: ReadonlyMap<string, boolean>; readonly team: Team | undefined };
type Held = { readonly connections: readonly Connection[]; readonly groups: readonly AccountGroup[] };

/** ページの様子。leaving と checking のほかは、人が次を選ぶまで変わらない */
type Scene =
  | { readonly kind: "leaving" | "checking" | "choose" | "done" | "denied" | "expired" | "unregistered" | "offline" | "gone" | "domainMissing" }
  | { readonly kind: "missing"; readonly scopes: readonly string[] }
  | { readonly kind: "mismatch"; readonly account: string | null; readonly domains: readonly string[] }
  | { readonly kind: "failed"; readonly text: MessageKey };

const SCOPE = "https://www.googleapis.com/auth/";
/** 権限の、利用者に出す名前。種類の宣言の権限がすべてあることは、テストが見る @internal */
export const SCOPE_NAMES: Readonly<Partial<Record<string, MessageKey>>> = {
  openid: "screens.connectGoogle.scopes.identity",
  [`${SCOPE}userinfo.email`]: "screens.connectGoogle.scopes.email",
  [`${SCOPE}drive.readonly`]: "screens.connectGoogle.scopes.driveRead",
  [`${SCOPE}drive.metadata.readonly`]: "screens.connectGoogle.scopes.driveMetadata",
  [`${SCOPE}documents.readonly`]: "screens.connectGoogle.scopes.documents",
  [`${SCOPE}spreadsheets.readonly`]: "screens.connectGoogle.scopes.spreadsheets",
  [`${SCOPE}presentations.readonly`]: "screens.connectGoogle.scopes.presentations",
  [`${SCOPE}drive.file`]: "screens.connectGoogle.scopes.driveFile",
};

/** 断られた理由ごとの様子。無い理由は、その文を出す */
const REFUSED: Readonly<Partial<Record<string, Scene>>> = {
  connection_denied: { kind: "denied" },
  connection_flow_invalid: { kind: "expired" },
  connector_app_missing: { kind: "unregistered" },
  domain_missing: { kind: "domainMissing" },
  feature_disabled: { kind: "gone" },
  not_found: { kind: "gone" },
};

/** 確定しなかった結果の様子。結果が分からなければ、もう一度押したときに、接続の一覧から確かめる */
function sceneOf(outcome: Exclude<WriteOutcome, { kind: "confirmed" }>): Scene {
  if (outcome.kind === "offline") return { kind: "offline" };
  if (outcome.kind !== "rejected") return { kind: "failed", text: "screens.connectGoogle.failed.unknown" };
  if (outcome.reason === "connection_scope_missing") return { kind: "missing", scopes: outcome.missing_scopes ?? [] };
  if (outcome.reason === "connection_company_mismatch") return { kind: "mismatch", account: outcome.account ?? null, domains: outcome.company_domains ?? [] };
  return REFUSED[outcome.reason] ?? { kind: "failed", text: reasonKey(outcome.reason) };
}

export function ConnectGoogleScreen({ client, io }: RouteScreenProps<"R31">) {
  const teamId = useSearchParams()[0].get("team") ?? "";
  // 「もう一度接続する」は、読み直すところから始める。選んだアカウントグループは覚えておく
  const [attempt, setAttempt] = useState(0);
  const [group, setGroup] = useState<HeldAccountGroupRef | null>(() => returnedGroup(window.sessionStorage, teamId));
  return (
    <main className="nd-browser-page">
      <div className="nd-browser-page-card" data-part="connect-google">
        <Entrance key={attempt} {...{ client, io, teamId, group }} onChoose={setGroup} onAgain={() => setAttempt(attempt + 1)} />
      </div>
    </main>
  );
}

type AttemptProps = { client: Client; io: ScreenIo; teamId: string; group: HeldAccountGroupRef | null; onChoose: (group: HeldAccountGroupRef) => void; onAgain: () => void };

/** 使えるかと自分のチームかを確かめてから、中を描く */
function Entrance(props: AttemptProps) {
  const { client, io, teamId, onAgain } = props;
  const spec = useMemo(
    (): ReadSpec<"R31", Entry> => ({
      reads: [
        { op: "feature_flags.get", item: {} },
        { op: "teams.list", item: {}, pages: "all" },
      ],
      offline: "unreadable",
      returnTo: connectGooglePath(teamId),
      select: (parts) => ({
        flags: new Map((parts["feature_flags.get"] as { flags: Flags } | undefined)?.flags.map(({ name, on }) => [name, on])),
        team: rowsOf<Team>(parts["teams.list"]).find(({ team_id }) => team_id === teamId),
      }),
    }),
    [teamId],
  );
  const read = useScreenRead(spec, client, io);
  const entry = valueOf(read);
  if (entry === null) return <NotRead {...{ read, onAgain }} />;
  const { flags, team } = entry;
  if (team === undefined || !connectorsOn(flags).some(({ id }) => id === GOOGLE)) return <Gone />;
  return <Connecting {...props} team={team} hasGroups={flags.get("account_groups") === true} />;
}

function Connecting({ client, io, teamId, team, hasGroups, group, onChoose, onAgain }: AttemptProps & { team: Team; hasGroups: boolean }) {
  const returnTo = connectGooglePath(teamId);
  const spec = useMemo(
    (): ReadSpec<"R31", Held> => ({
      reads: [{ op: "connections.list", item: {}, pages: "all" }, ...(hasGroups ? [{ op: "account_groups.list", item: {} } as const] : [])],
      offline: "unreadable",
      returnTo,
      select: (parts) => ({ connections: rowsOf<Connection>(parts["connections.list"]).filter(({ connector }) => connector === GOOGLE), groups: rowsOf<AccountGroup>(parts["account_groups.list"]) }),
    }),
    [hasGroups, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const held = valueOf(read);
  const writer = useWriter(client, io, { returnTo });
  const [scene, setScene] = useState<Scene>({ kind: "leaving" });

  const send = async (op: "connections.create" | "connections.complete", values: object, onConfirmed: (item: Record<string, unknown>) => void) => {
    const outcome = await writer.submit(op, values, { ids: {} }).catch((): WriteOutcome => ({ kind: "failed" }));
    // サインインし直すために離れるところでは、何も変えない
    if (outcome.kind === "aborted") return;
    if (outcome.kind === "confirmed") onConfirmed(outcome.item["item"] as Record<string, unknown>);
    else setScene(sceneOf(outcome));
  };
  const finish = (returned: ConnectorReturn) => {
    if ("failed" in returned) return setScene({ kind: returned.failed === "refused" ? "denied" : "expired" });
    setScene({ kind: "checking" });
    void send("connections.complete", returned, () => setScene({ kind: "done" }));
  };
  const start = ({ connections, groups }: Held, chosen: HeldAccountGroupRef | null) => {
    // 会社と個人のアカウントを取り違えないよう、アカウントグループが 2 つ以上の人にだけ、入れる先を選ばせる
    const isMany = groups.length > 1;
    if (isMany && chosen !== "any" && !groups.some(({ account_group }) => account_group === chosen)) return setScene({ kind: "choose" });
    const into = isMany && chosen !== null ? { account_group: chosen } : {};
    const row = connections.find(({ account_group }) => !isMany || account_group === chosen);
    if (row?.state === "connected") return setScene({ kind: "done" });
    setScene({ kind: "leaving" });
    const target = row === undefined ? { team_id: teamId, access: "write", ...into } : { connection_id: row.connection_id };
    void send("connections.create", { connector: GOOGLE, ...target }, (item) => {
      const { state, authorize_url } = item as OneItem<"connections.create">;
      // 「どのグループでも使う」は流れの記録に置けないので、やり直すときに選び直す
      saveConnectorFlow(window.sessionStorage, { connector: GOOGLE, state, team: teamId, ...(isMany && chosen !== null && chosen !== "any" ? { group: chosen } : {}) });
      window.location.assign(authorize_url);
    });
  };

  // 読めたら 1 度だけ、戻りがあれば受け取り、無ければ始める
  const began = useRef(false);
  useEffect(() => {
    if (held === null || began.current) return;
    began.current = true;
    const back = takeConnectorReturn(window.sessionStorage, teamId);
    if (back === null) start(held, group);
    else finish(back.returned);
  }, [held]);

  if (held === null) return <NotRead {...{ read, onAgain }} />;
  if (scene.kind === "choose") {
    const choose = (chosen: HeldAccountGroupRef) => {
      onChoose(chosen);
      start(held, chosen);
    };
    return <GroupChoice groups={held.groups} onChoose={choose} />;
  }
  return <SceneCard {...{ scene, team, onAgain }} />;
}

/** ほかのページと同じ「見つからない」。使えないことと、自分のチームでないことを分けない */
function Gone() {
  const { t } = useI18n();
  return (
    <>
      <h1>{t(titleKeyOf("R31"))}</h1>
      <EmptyState kind="notFound" nextTo={routePath("R2")} />
    </>
  );
}

/** 読めていない間。オフラインでは、オンラインになってから押すことを出す */
function NotRead({ read, onAgain }: { read: ScreenReadView<unknown>; onAgain: () => void }) {
  const { t } = useI18n();
  if (read.kind === "offline") return <Card scene="offline" title="screens.connectGoogle.offline.title" body={t("screens.connectGoogle.offline.body")} acts={<Again onAgain={onAgain} />} />;
  return (
    <>
      <h1>{t(titleKeyOf("R31"))}</h1>
      <Unread read={read} />
    </>
  );
}

function GroupChoice({ groups, onChoose }: { groups: readonly AccountGroup[]; onChoose: (group: HeldAccountGroupRef) => void }) {
  const { t } = useI18n();
  const acts = placesOf(groups, t).map(({ value, label }) => (
    <Button key={value} onClick={() => onChoose(value)}>
      {label}
    </Button>
  ));
  return <Card scene="choose" title="screens.connectGoogle.choose.title" body={t("screens.connectGoogle.choose.body")} acts={acts} />;
}

function SceneCard({ scene, team, onAgain }: { scene: Scene; team: Team; onAgain: () => void }) {
  const { t } = useI18n();
  const again = <Again onAgain={onAgain} />;
  switch (scene.kind) {
    case "gone":
      return <Gone />;
    case "done":
      return (
        <Card scene="done" tone="done" title="screens.connectGoogle.done.title" body={t("screens.connectGoogle.done.body")} acts={<Back isPrimary />}>
          <p className="nd-note">{t("screens.connectGoogle.done.note")}</p>
        </Card>
      );
    case "denied":
      return (
        <Card
          scene="denied"
          title="screens.connectGoogle.denied.title"
          body={t("screens.connectGoogle.denied.body")}
          acts={
            <>
              {again}
              <Back />
            </>
          }
        />
      );
    case "missing":
      return (
        <Card scene="missing" tone="failed" title="screens.connectGoogle.missing.title" body={t("screens.connectGoogle.missing.body")} acts={again}>
          <ul>
            {scene.scopes.map((scope) => {
              const name = SCOPE_NAMES[scope];
              return <li key={scope}>{name === undefined ? scope : t(name)}</li>;
            })}
          </ul>
        </Card>
      );
    case "mismatch":
      return (
        <Card scene="mismatch" tone="failed" title="screens.connectGoogle.mismatch.title" body={t("screens.connectGoogle.mismatch.body", { team: team.name })} acts={again}>
          <dl>
            <dt>{t("screens.connectGoogle.mismatch.account")}</dt>
            <dd>{scene.account ?? t("screens.connectGoogle.mismatch.unknown")}</dd>
            <dt>{t("screens.connectGoogle.mismatch.domains")}</dt>
            {scene.domains.map((domain) => (
              <dd key={domain}>{domain}</dd>
            ))}
          </dl>
        </Card>
      );
    case "unregistered":
    case "domainMissing":
      return <OwnerNeeded scene={scene.kind} team={team} />;
    case "failed":
      return <Card scene="failed" tone="failed" title="screens.connectGoogle.failed.title" body={t(scene.text)} acts={again} />;
    case "expired":
    case "offline":
      return <Card scene={scene.kind} title={`screens.connectGoogle.${scene.kind}.title`} body={t(`screens.connectGoogle.${scene.kind}.body`)} acts={again} />;
    default: {
      const kind = scene.kind === "checking" ? "checking" : "leaving";
      return <Card scene={kind} title={`screens.connectGoogle.${kind}.title`} body={t(`screens.connectGoogle.${kind}.body`)} />;
    }
  }
}

/** チームが、アプリか会社のドメインを登録していない。オーナーには登録する所を、メンバーにはだれに頼むかを出す */
function OwnerNeeded({ scene, team: { team_id, name, my_role } }: { scene: "unregistered" | "domainMissing"; team: Team }) {
  const { t } = useI18n();
  const isOwner = my_role === "owner";
  const register = (
    <Link className="nd-button" data-variant="primary" to={teamConnectorsPath(team_id)}>
      {t(`screens.connectGoogle.${scene}.register`)}
    </Link>
  );
  return <Card scene={scene} title={`screens.connectGoogle.${scene}.title`} body={t(`screens.connectGoogle.${scene}.${isOwner ? "owner" : "member"}`, { team: name })} acts={isOwner ? register : <Back isPrimary />} />;
}

type CardProps = { scene: Scene["kind"]; tone?: "done" | "failed"; title: MessageKey; body: string; acts?: ReactNode; children?: ReactNode };

function Card({ scene, tone, title, body, acts, children }: CardProps) {
  const { t } = useI18n();
  return (
    <>
      <h1 data-tone={tone}>{t(title)}</h1>
      <p role="status" data-scene={scene}>
        {body}
      </p>
      {children}
      {acts === undefined ? null : <div className="nd-browser-page-actions">{acts}</div>}
    </>
  );
}

function Again({ onAgain }: { onAgain: () => void }) {
  const { t } = useI18n();
  return (
    <Button variant="primary" onClick={onAgain}>
      {t("screens.connectGoogle.again")}
    </Button>
  );
}

function Back({ isPrimary = false }: { isPrimary?: boolean }) {
  const { t } = useI18n();
  return (
    <Link className="nd-button" data-variant={isPrimary ? "primary" : "normal"} to={routePath("R2")}>
      {t("screens.connectGoogle.back")}
    </Link>
  );
}
