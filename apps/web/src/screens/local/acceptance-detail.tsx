import { type ReactNode, useContext, useEffect, useState } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { RouteClient, RouteScreenProps, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { documentsPath } from "../../routes/route-table.ts";
import { DetailList } from "../../ui/detail-list.tsx";
import { Loading } from "../../ui/loading.tsx";
import { UrlText } from "../../ui/url-text.tsx";
import { githubFileUrl } from "../documents/links.ts";
import { DetailTabContext } from "../frame/detail-tab.ts";
import { SearchLink, usePlace } from "../shared/place.tsx";
import { AcceptanceActions, AcceptanceResult, type Ending, usePlaceName } from "./acceptance-actions.tsx";
import { useAcceptanceTests } from "./acceptance-lists.ts";
import { type AcceptanceTest, isAskedElsewhere, testAt } from "./acceptance-view.ts";
import { DetailPanel } from "./detail-panel.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { containerOfRow } from "./session-list.ts";
import { currentPlaceIn } from "./session-move-chain.ts";
import { sessionNameOf } from "./session-nav.tsx";
import { testTarget, withPanel } from "./side-panel.tsx";

// 受け入れテストの詳細（#2718。docs/nd-factory/human-checks.md の「詳細」）。操作は acceptance-actions.tsx が持つ（#2746）

type AcceptanceDetailProps = {
  client: RouteClient<"R17">;
  io: ScreenIo;
  machineId: string;
  containerId: string;
  // テストを指す、URL の後ろの値
  search: string;
  // 進捗へ戻るリンクを出すか。進捗が別のパネルにあれば出さない
  back: boolean;
  // タブに出す題が分かった・分からなくなった
  onTitle?: (title: string | null) => void;
};

/** 答えたか要らないとしたテストの終わり方。ほかのタブを見て戻っても結果を出せるよう、ページを開いている間だけ覚える。鍵はテストを指す URL の値 */
const endings = new Map<string, Ending>();

/** 詳細の中身。会話の中のパネル（640 px 未満）と、受け入れテストの詳細のパネルが同じものを描く */
export function AcceptanceDetail({ client, io, machineId, containerId, search, back, onTitle }: AcceptanceDetailProps) {
  const { t } = useI18n();
  const { lists, isRead } = useAcceptanceTests({ client, device: io.device, machineId, containerId });
  const feed = useContext(SessionFeedContext);
  const container = containerOfRow({ machine_id: machineId, container_id: containerId }, feed.containers);
  const target = testTarget(search);
  const key = JSON.stringify([target.repo?.toLowerCase(), target.id]);
  const test = testAt(lists, target);
  const [kept, setKept] = useState<Ending | null>(() => endings.get(key) ?? null);
  const keep = (ending: Ending | null) => {
    if (ending === null) endings.delete(key);
    else endings.set(key, ending);
    setKept(ending);
  };
  // 直って戻ったか、始め直したテストに、前の終わり方を当てない
  const ending = test === null || test.started?.start_id === kept?.test.started?.start_id ? kept : null;
  const isDropping = test?.started?.kind === "drop";
  useEffect(() => {
    if (isDropping && test !== null) keep({ test, word: "drop", approvalId: null });
    else if (ending === null && kept !== null) keep(null);
  }, [isDropping, test?.started?.start_id]);
  const named = test ?? ending?.test ?? null;
  const title = named === null ? null : `#${named.issue} ${named.title}`;
  useEffect(() => onTitle?.(title), [title]);
  return (
    <div className="nd-acceptance-detail" data-part="acceptance-detail">
      {back ? (
        <p>
          <SearchLink search={withPanel(search, { panel: "queue" })}>{t("local.queue.run.back")}</SearchLink>
        </p>
      ) : null}
      {test !== null ? (
        <>
          <TestDetail test={test} isReflecting={ending !== null && ending.approvalId !== null} projectId={container?.project_id ?? null} />
          <AcceptanceActions client={client} io={io} machineId={machineId} containerId={containerId} container={container} search={search} test={test} lists={lists} ending={ending} onEnded={keep} />
        </>
      ) : isRead && ending !== null ? (
        <>
          <Check test={ending.test} />
          <AcceptanceResult ending={ending} lists={lists} search={search} />
        </>
      ) : !isRead && io.online() ? (
        <Loading />
      ) : ( <p className="nd-note">{t(isRead ? "local.queue.acceptance.detail.notFound" : "state.offlineNotCached")}</p>
      )}
    </div>
  );
}

/** 確認すること */
const Check = ({ test: { check, truncated } }: { test: AcceptanceTest }) => (
  <h3 data-part="acceptance-title">
    <UrlText text={check} />
    <Cut on={truncated.includes("check")} />
  </h3>
);

/** isReflecting は、人が答えて、Issue への反映を待っているか */
function TestDetail({ test, isReflecting, projectId }: { test: AcceptanceTest; isReflecting: boolean; projectId: string | null }) {
  const { t } = useI18n();
  const placeName = usePlaceName();
  const { waiting, environment } = test;
  return (
    <>
      <Check test={test} />
      <DetailList
        items={[
          { name: t("local.queue.acceptance.detail.state"), value: <span data-part="acceptance-state">{t(isReflecting ? "local.queue.acceptance.detail.reflecting" : stateKey(test))}</span> },
          ...(waiting === null
            ? []
            : [
                {
                  name: t("local.queue.acceptance.detail.waiting"),
                  value: (
                    <span data-part="acceptance-waiting" data-wait={waiting.for}>
                      {t(`local.queue.acceptance.wait.${waiting.for}`)}
                      {waiting.note === null ? null : <span className="nd-note nd-acceptance-note">{waiting.note}</span>}
                    </span>
                  ),
                },
              ]),
          {
            name: t("local.queue.acceptance.place"),
            value: (
              <span data-part="acceptance-environment">
                {placeName(environment)}
                {environment.note === null ? null : <span className="nd-note nd-acceptance-note">{environment.note}</span>}
              </span>
            ),
          },
          { name: t("local.queue.acceptance.detail.issue"), value: <IssueLink test={test} /> },
        ]}
      />
      <section data-part="acceptance-guide" aria-label={t("local.queue.acceptance.detail.guide")}>
        <h4>{t("local.queue.acceptance.detail.guide")}</h4>
        <Guide test={test} projectId={projectId} />
      </section>
    </>
  );
}

/** 今の状態の文言。始めていないものは、オーガナイザーが先に頼んだか、待っているものがあるかで分ける */
function stateKey(test: AcceptanceTest) {
  if (test.state !== null) return `local.queue.acceptance.state.${test.state}` as const;
  if (isAskedElsewhere(test)) return "local.queue.acceptance.detail.asked";
  return test.waiting === null ? "local.queue.acceptance.detail.ready" : "local.queue.acceptance.detail.held";
}

const Cut = ({ on }: { on: boolean }) => {
  const { t } = useI18n();
  return on ? <span className="nd-note" data-part="acceptance-cut">{t("local.queue.acceptance.cut")}</span> : null;
};

const ExternalLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a className="nd-inline" href={href} target="_blank" rel="noopener noreferrer">
    {children}
  </a>
);

const IssueLink = ({ test: { url, github, issue, title } }: { test: AcceptanceTest }) => (
  <ExternalLink href={url}>
    {`${github}#${issue}`} {title}
  </ExternalLink>
);

/** 手順書。文書を指す行は文書へのリンク、手順のある行はその手順、どちらも無ければ「手順書なし」の案内と元の Issue へのリンク */
function Guide({ test, projectId }: { test: AcceptanceTest; projectId: string | null }) {
  const { t } = useI18n();
  const { document, steps, github, truncated } = test;
  if (document !== null) {
    const { path, heading } = document;
    return (
      <div data-guide="document">
        <p>{heading === null ? path : t("local.queue.acceptance.detail.heading", { path, heading })}</p>
        <p className="nd-acceptance-links">
          {projectId === null ? null : (
            <Link className="nd-inline" to={documentsPath(projectId, { repo: github, path })}>
              {t("local.queue.acceptance.detail.openDocument")}
            </Link>
          )}
          <ExternalLink href={githubFileUrl({ repository: github, commit: "HEAD" }, path)}>{t("local.queue.acceptance.detail.openGithub")}</ExternalLink>
        </p>
      </div>
    );
  }
  if (steps === null) {
    return (
      <div role="note" data-guide="none">
        <p>
          <strong>{t("local.queue.acceptance.detail.noGuide")}</strong>
        </p>
        <p>{t("local.queue.acceptance.detail.noGuideNext")}</p>
        {test.state === null ? <p>{t("local.queue.acceptance.detail.noGuideStart")}</p> : null}
        <p>
          <IssueLink test={test} />
        </p>
      </div>
    );
  }
  return (
    <dl className="nd-verify-step" data-guide="steps">
      {(["open", "do", "expect"] as const).map((field) => (
        <div key={field} data-line={field}>
          <dt>{t(`local.queue.acceptance.detail.steps.${field}`)}</dt>
          <dd>
            <UrlText text={steps[field]} />
            <Cut on={truncated.includes(field)} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** 受け入れテストの詳細のパネル。実行の詳細（run-detail.tsx）と同じく、会話の部品に頼らずに枠が描く。フィーチャートグルが Off なら、何も出さずにタブを外す */
export function AcceptanceDetailScreen({ client, io, params }: RouteScreenProps<"R17">) {
  const i18n = useI18n();
  const flags = useContext(FeatureFlagsContext);
  const feed = useContext(SessionFeedContext);
  const tab = useContext(DetailTabContext);
  const { search } = usePlace();
  // 別の PC で再開したセッションは、再開した先の値を読む
  const place = currentPlaceIn(feed, { machine_id: params["machineId"] ?? "", container_id: params["containerId"] ?? "", session_id: params["sessionId"] ?? "" });
  const { machine_id: machineId, container_id: containerId } = place;
  const on = flags.get("acceptance_tests") === true;
  // フィーチャートグルをまだ読めていない間（空）は、Off と決めずに待つ
  const isOff = !on && flags.size > 0;
  useEffect(() => {
    if (isOff) tab?.close();
  }, [isOff]);
  const [title, setTitle] = useState<string | null>(null);
  useEffect(() => tab?.named(title), [title]);
  if (!on) return null;
  return (
    <DetailPanel kind="test" title={title} session={sessionNameOf([...feed.rows, ...feed.movedAway], place, i18n)}>
      <AcceptanceDetail
        key={search}
        client={client}
        io={io}
        machineId={machineId}
        containerId={containerId}
        search={search}
        back={false}
        onTitle={setTitle}
      />
    </DetailPanel>
  );
}
