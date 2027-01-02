import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { GRANTED, type SetupCandidate, type SetupResult } from "@nd-factory/contracts/cloud-setup";
import { useId } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey, Translator } from "../i18n/translate.ts";
import { DetailList } from "../ui/detail-list.tsx";

// クラウドの連携で使えるロールかプロバイダの見せ方。「管理者に頼む」の貼り付けの確かめと、「自動設定」の実行の前の確かめと結果が、同じものを使う

const WORDS = "screens.cloudFederation.admin";

/** 調べた中身のうち、確かめに出すもの */
export type Found = Pick<SetupResult, "account" | "candidates" | "more_candidates" | "undecided" | "hidden">;

/** 1 つだけで、選ばずに使えるか。出せなかった候補があるときは、1 つだけ見えていても選ばせる */
const isSingle = ({ candidates, more_candidates }: Found): boolean => candidates.length === 1 && more_candidates === 0;

/** 使うと決まった候補。2 つ以上あるのに選んでいなければ undefined */
export const pickedOf = (found: Found, chosen: number | null): SetupCandidate | undefined => (isSingle(found) ? found.candidates[0] : chosen === null ? undefined : found.candidates[chosen]);

/** つながる先のアカウントかプロジェクトの行 */
export const accountItem = (t: Translator, cloud: CloudName, { number, id }: Found["account"]) => ({
  name: t(cloud === "aws" ? `${WORDS}.account` : `${WORDS}.project`),
  value: id === null ? number : t(`${WORDS}.projectValue`, { number, id }),
});

type ChoiceProps = { cloud: CloudName; found: Found; chosen: number | null; onChoose: (index: number) => void; hiddenKey: MessageKey };

/** 候補と今の権限。2 つ以上なら、どれも選ばない様子から 1 つを選ばせる */
export function CandidateChoice({ cloud, found, chosen, onChoose, hiddenKey }: ChoiceProps) {
  const { t } = useI18n();
  const name = useId();
  const { candidates } = found;
  return (
    <>
      {candidates.length === 0 ? null : isSingle(found) ? (
        <CandidateView cloud={cloud} candidate={candidates[0]!} />
      ) : (
        <fieldset className="nd-choices">
          <legend>{t(`${WORDS}.choose`)}</legend>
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
      {found.more_candidates === 0 ? null : <p className="nd-note">{t(`${WORDS}.moreCandidates`, { number: found.more_candidates })}</p>}
      {found.undecided === 0 ? null : <p className="nd-note">{t(`${WORDS}.undecided`, { number: found.undecided })}</p>}
      {found.hidden ? <p data-part="cloud-hidden">{t(hiddenKey)}</p> : null}
    </>
  );
}

// スクリプトが、ロールに直に書いたポリシーの名前に付ける印
const INLINE = "inline:";

/** 1 つのロールかプロバイダと、今の権限 */
export function CandidateView({ cloud, candidate }: { cloud: CloudName; candidate: SetupCandidate }) {
  const { t } = useI18n();
  const { value, service_account, permissions, more_permissions } = candidate;
  const names = [
    ...permissions.map((permission) => (permission.startsWith(INLINE) ? t(`${WORDS}.inline`, { name: permission.slice(INLINE.length) }) : permission)),
    ...(more_permissions === 0 ? [] : [t(`${WORDS}.morePermissions`, { number: more_permissions })]),
  ];
  const onlyGranted = more_permissions === 0 && permissions.every((permission) => permission === GRANTED[cloud]);
  return (
    <>
      <DetailList
        items={[
          { name: t(`fields.cloud_federations_update.${cloud === "aws" ? "role_arn" : "provider"}.label`), value },
          ...(service_account === null ? [] : [{ name: t("fields.cloud_federations_update.service_account.label"), value: service_account }]),
          { name: t(`${WORDS}.permissions`), value: names.length === 0 ? t(`${WORDS}.noPermissions`) : names.join(", ") },
        ]}
      />
      {onlyGranted ? null : <p data-part="cloud-strong">{t(`${WORDS}.notOnlyRead`)}</p>}
    </>
  );
}
