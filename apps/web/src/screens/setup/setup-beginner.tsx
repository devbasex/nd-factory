import { DOCKER_MIN_MAJOR, SMALL_DISK_GB, START_FREE_GB } from "@nd-factory/contracts/pc-requirements";
import { type ReactNode, useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { CopyButton } from "../../ui/copy-button.tsx";
import { openExternal } from "../../ui/external-link-dialog.tsx";
import { GuideText } from "../../ui/guide-text.tsx";
import { Loading } from "../../ui/loading.tsx";
import { GuideModeChoice, isGuideUnchosen } from "../me-guide-mode.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { PrivateRepositoryCreate } from "../work/ndf-home-create.tsx";

// セットアップ（R18）の、進め方を選ぶ所と、ビギナーモードに限らず出す「用意するもの」と、ビギナーモードだけのステップ（docs/nd-factory/beginner-mode.md の「セットアップ」）

/** 最初のリポジトリに埋めておく名前 */
export const FIRST_REPOSITORY_NAME = "my-first-app";
const GITHUB_SIGNUP_URL = "https://github.com/signup";

type SelfRow = ListRow<"users.get">;
type GuideStartProps = { client: RouteClient<"R14">; io: ScreenIo; invited: boolean; children: ReactNode };

/** 進め方をまだ選んでいない人に、選ぶ欄と用意するものを出す。選んだことがあるか、読めなければ、すぐ children（ステップ）を出す */
export function GuideStart({ client, io, invited, children }: GuideStartProps) {
  const { t } = useI18n();
  const returnTo = routePath("R18");
  // 端末の写しは古いことがあり、選んだ人にもう一度聞いてしまうので使わない
  const spec = useMemo(
    (): ReadSpec<"R14", SelfRow | null> => ({
      reads: [{ op: "users.get", item: {} }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["users.get"] ?? null) as SelfRow | null,
    }),
    [returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const row = valueOf(read);
  // 選ぶ所を出しているか。選ぶと読み直しで「選んだ」に変わるので、用意するものを見て進むまで、初めに読めた値で決めたまま保つ
  const [choosing, setChoosing] = useState<boolean | null>(null);
  if (choosing === null && row !== null) setChoosing(isGuideUnchosen(row));
  if (read.kind === "loading") return <Loading />;
  if (row === null || choosing !== true) return children;
  return (
    <section className="nd-setup" data-part="setup-guide">
      <h2>{t("screens.setup.guide.title")}</h2>
      <GuideModeChoice
        {...{ client, io, returnTo, read, row }}
        after={(saving) => (
          <section data-part="setup-preparations">
            <h2>{t("screens.setup.prepare.title")}</h2>
            <Preparations invited={invited} />
            <p>
              <Button variant="primary" disabled={saving} onClick={() => setChoosing(false)}>
                {t("screens.setup.prepare.start")}
              </Button>
            </p>
          </section>
        )}
      />
    </section>
  );
}

type OthersPreparation = "organization" | "pcAdmin" | "claude";
const OWN_PREPARATIONS = ["computer", "docker", "space", "github"] as const;

/** 用意するもの。自分だけでは用意できず日数のかかるものを先に並べ、依頼文を写せるようにする。招待された人の組織の承認は、オーナーが済ませている */
export function Preparations({ invited }: { invited: boolean }) {
  const { t } = useI18n();
  const others: readonly OthersPreparation[] = invited ? ["pcAdmin", "claude"] : ["organization", "pcAdmin", "claude"];
  const params = { url: window.location.origin, docker: DOCKER_MIN_MAJOR, free: START_FREE_GB, small: SMALL_DISK_GB };
  return (
    <>
      <h3>{t("screens.setup.prepare.others.title")}</h3>
      <p className="nd-note">{t("screens.setup.prepare.others.note")}</p>
      <ul>
        {others.map((id) => {
          const item = t(`screens.setup.prepare.${id}.name`);
          const request = t(`screens.setup.prepare.${id}.request`, params);
          return (
            <li key={id} data-preparation={id}>
              <b>{item}</b>
              <p className="nd-note">{t(`screens.setup.prepare.${id}.when`)}</p>
              <p>{t(`screens.setup.prepare.${id}.body`)}</p>
              <details>
                <summary>{t("screens.setup.prepare.request.show")}</summary>
                <p className="nd-setup-request">{request}</p>
              </details>
              <CopyButton announce text={request} labelKey="screens.setup.prepare.request.copyOf" values={{ item }} shown={t("screens.setup.prepare.request.copy")} />
            </li>
          );
        })}
      </ul>
      <h3>{t("screens.setup.prepare.own.title")}</h3>
      <ul>
        {OWN_PREPARATIONS.map((id) => (
          <li key={id} data-preparation={id}>
            {t(`screens.setup.prepare.own.${id}`, params)}
          </li>
        ))}
      </ul>
    </>
  );
}

const SIGNUP_STEPS: readonly MessageKey[] = [
  "screens.setup.steps.account.signup.email",
  "screens.setup.steps.account.signup.password",
  "screens.setup.steps.account.signup.username",
  "screens.setup.steps.account.signup.verify",
  "screens.setup.steps.account.signup.twoFactor",
];

/** GitHub のアカウントを用意。GitHub の側はまだ読めないので、本人が「持っている」を押すと済む */
export function AccountBody({ onReady }: { onReady: () => void }) {
  const { t } = useI18n();
  const [creating, setCreating] = useState(false);
  return (
    <div className="nd-setup-body">
      <p>{t("screens.setup.steps.account.lead")}</p>
      {creating ? (
        <>
          <ol>
            {SIGNUP_STEPS.map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </ol>
          <p>
            <Button variant="primary" onClick={() => openExternal(GITHUB_SIGNUP_URL)}>
              {t("screens.setup.steps.account.open")}
            </Button>
            <Button onClick={onReady}>{t("screens.setup.steps.account.created")}</Button>
          </p>
        </>
      ) : (
        <p>
          <Button onClick={onReady}>{t("screens.setup.steps.account.have")}</Button>
          <Button onClick={() => setCreating(true)}>{t("screens.setup.steps.account.create")}</Button>
        </p>
      )}
    </div>
  );
}

/** 最初のリポジトリを作成。GitHub のページで作り、戻って「作成した」を押すと済む */
export function RepositoryBody({ onMade }: { onMade: () => void }) {
  const { t } = useI18n();
  return (
    <div className="nd-setup-body">
      <p>
        <GuideText text={t("screens.setup.steps.repository.lead")} />
      </p>
      <PrivateRepositoryCreate name={FIRST_REPOSITORY_NAME} part="first-repository-create" note="screens.setup.steps.repository.nameNote" />
      <p>
        <Button onClick={onMade}>{t("screens.setup.steps.repository.made")}</Button>
      </p>
    </div>
  );
}

/** GitHub App のインストールのページで、作ったリポジトリだけを選ぶ所の図。GitHub のページの語は英語のまま出す */
export function RepositoryAccessFigure() {
  const { t } = useI18n();
  return (
    <figure className="nd-setup-figure" data-part="repository-access">
      <div role="img" aria-label={t("screens.setup.steps.github.figureLabel", { name: FIRST_REPOSITORY_NAME })}>
        <p>○ All repositories</p>
        <p data-pick="true">
          <b>◉ Only select repositories</b>
        </p>
        <p data-pick="true">✓ {FIRST_REPOSITORY_NAME}</p>
      </div>
      <figcaption className="nd-note">{t("screens.setup.steps.github.figureNote", { name: FIRST_REPOSITORY_NAME })}</figcaption>
    </figure>
  );
}
