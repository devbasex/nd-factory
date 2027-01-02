import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { GRANTED, plainLine, readSetupResult, SETUP_TEXTS, type SetupCandidate, type SetupResult, setupScript } from "@nd-factory/contracts/cloud-setup";
import { useId, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { Translator } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { CopyResult, useCopy } from "../ui/copy-button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { TextField } from "../ui/text-field.tsx";

// クラウドの連携の「管理者に頼む」（docs/nd-factory/detail/secrets.md の「管理者に頼む」）。
// 頼む文と準備のスクリプトを 1 回で写し、返ってきた文字を 1 つの欄で受ける。保存の前に、対象の番号と今の権限を見せる

type Trust = { readonly issuer: string; readonly subject: string };
const WORDS = "screens.cloudFederation";

/** 頼む文とスクリプト。表示中の言語で書く。利用者の付けた名前は、1 行の文字にしてから入れる */
function requestText(t: Translator, cloud: CloudName, { issuer, subject }: Trust, projectName: string): string {
  const params = { project: plainLine(projectName), cloud: t(`${WORDS}.clouds.${cloud}`) };
  const script = setupScript({
    cloud,
    issuer,
    subject,
    mode: "apply",
    notes: [t(`${WORDS}.notes.title`, params), t(`${WORDS}.notes.makes.${cloud}`), t(`${WORDS}.notes.grants.${cloud}`)],
    texts: Object.fromEntries(SETUP_TEXTS.map((name) => [name, t(`${WORDS}.script.${name}`)])) as Record<(typeof SETUP_TEXTS)[number], string>,
  });
  return [t(`${WORDS}.request.intro`, params), "", t(`${WORDS}.request.${cloud}`), "", t(`${WORDS}.request.from`), `${script}${t(`${WORDS}.request.to`)}`, ""].join("\n");
}

type Props = { projectName: string; trust: Trust; cloud: CloudName; online: boolean; busy: boolean; onSave: (candidate: SetupCandidate) => void };

export function CloudAdminRequest({ projectName, trust, cloud, online, busy, onSave }: Props) {
  const { t } = useI18n();
  const request = requestText(t, cloud, trust, projectName);
  const { result: copied, copy } = useCopy(request);
  const [pasted, setPasted] = useState("");
  // 2 つ以上あるときに選んだもの。貼り直したら選び直す
  const [chosen, setChosen] = useState<number | null>(null);
  const reading = pasted.trim() === "" ? null : readSetupResult(pasted, { cloud, ...trust });
  const result = reading?.ok === true ? reading.result : null;
  const picked = result === null ? undefined : isSingle(result) ? result.candidates[0] : chosen === null ? undefined : result.candidates[chosen];
  return (
    <div data-part="cloud-admin">
      <h4>{t(`${WORDS}.admin.send`)}</h4>
      <p className="nd-note">{t(`${WORDS}.admin.sendLead`)}</p>
      <p>
        <Button variant="primary" onClick={copy}>
          {t(`${WORDS}.admin.copy`)}
        </Button>
      </p>
      <CopyResult result={copied} />
      <details>
        <summary>{t(`${WORDS}.admin.show`)}</summary>
        <div className="nd-scroll nd-code nd-code-wrap" tabIndex={0}>
          <pre>{request}</pre>
        </div>
      </details>
      <h4>{t(`${WORDS}.admin.paste`)}</h4>
      <TextField
        label={t(`${WORDS}.admin.pasted`)}
        multiline
        value={pasted}
        onChange={(text) => {
          setPasted(text);
          setChosen(null);
        }}
        {...(reading?.ok === false ? { errorKey: `${WORDS}.admin.refusals.${reading.refusal}` as const } : {})}
      />
      {result === null ? null : <ResultCheck result={result} chosen={chosen} onChoose={setChosen} />}
      <p>
        <Button needsConnection={!online} disabled={busy || picked === undefined} onClick={() => picked !== undefined && onSave(picked)}>
          {t(`${WORDS}.save`)}
        </Button>
      </p>
    </div>
  );
}

// 出せなかった候補があるときは、1 つだけ見えていても選ばせる
const isSingle = ({ candidates, more_candidates }: SetupResult): boolean => candidates.length === 1 && more_candidates === 0;

// 保存の前の確かめ。文字はだれでも作れるので、つながる先の番号と今の権限を必ず見せる
function ResultCheck({ result, chosen, onChoose }: { result: SetupResult; chosen: number | null; onChoose: (index: number) => void }) {
  const { t } = useI18n();
  const name = useId();
  const { cloud, account, candidates } = result;
  const number = account.id === null ? account.number : t(`${WORDS}.admin.projectValue`, { number: account.number, id: account.id });
  return (
    <div data-part="cloud-result">
      <p role="status">{t(`${WORDS}.admin.read`)}</p>
      <DetailList items={[{ name: t(cloud === "aws" ? `${WORDS}.admin.account` : `${WORDS}.admin.project`), value: number }]} />
      <p className="nd-note">{t(`${WORDS}.admin.checkAccount`)}</p>
      {isSingle(result) ? (
        <CandidateView cloud={cloud} candidate={candidates[0]!} />
      ) : (
        <fieldset className="nd-choices">
          <legend>{t(`${WORDS}.admin.choose`)}</legend>
          {candidates.map((candidate, index) => (
            <div key={`${candidate.value} ${candidate.service_account}`}>
              <label>
                <input type="radio" name={name} checked={chosen === index} onChange={() => onChoose(index)} />
                <span>{[candidate.value, candidate.service_account].filter((text) => text !== null).join(" ")}</span>
              </label>
              <CandidateView cloud={cloud} candidate={candidate} />
            </div>
          ))}
        </fieldset>
      )}
      {result.more_candidates === 0 ? null : <p className="nd-note">{t(`${WORDS}.admin.moreCandidates`, { number: result.more_candidates })}</p>}
      {result.undecided === 0 ? null : <p className="nd-note">{t(`${WORDS}.admin.undecided`, { number: result.undecided })}</p>}
      {result.hidden ? <p data-part="cloud-hidden">{t(`${WORDS}.admin.hidden`)}</p> : null}
    </div>
  );
}

// スクリプトが、ロールに直に書いたポリシーの名前に付ける印
const INLINE = "inline:";

function CandidateView({ cloud, candidate }: { cloud: CloudName; candidate: SetupCandidate }) {
  const { t } = useI18n();
  const { value, service_account, permissions, more_permissions } = candidate;
  const names = [
    ...permissions.map((permission) => (permission.startsWith(INLINE) ? t(`${WORDS}.admin.inline`, { name: permission.slice(INLINE.length) }) : permission)),
    ...(more_permissions === 0 ? [] : [t(`${WORDS}.admin.morePermissions`, { number: more_permissions })]),
  ];
  const onlyGranted = more_permissions === 0 && permissions.every((permission) => permission === GRANTED[cloud]);
  return (
    <>
      <DetailList
        items={[
          { name: t(`fields.cloud_federations_update.${cloud === "aws" ? "role_arn" : "provider"}.label`), value },
          ...(service_account === null ? [] : [{ name: t("fields.cloud_federations_update.service_account.label"), value: service_account }]),
          { name: t(`${WORDS}.admin.permissions`), value: names.length === 0 ? t(`${WORDS}.admin.noPermissions`) : names.join(", ") },
        ]}
      />
      {onlyGranted ? null : <p data-part="cloud-strong">{t(`${WORDS}.admin.notOnlyRead`)}</p>}
    </>
  );
}
