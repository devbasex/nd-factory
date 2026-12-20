import { useContext, useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatNumber } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { usePollWhile } from "./shared/poll.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// 設定の「アカウント」の「シークレット」の「PC から転送」（docs/nd-factory/secret-transfer.md の「フロント」の 1・2）。PC を選んで探すよう頼み、
// PC が返した候補の名前・種類・見つけた場所・大きさ・推す扱いを並べる。値は受け取らず、値の欄も持たない。選んで送る確定は、実装の分け方の 4・5 で足す

type Scan = ListRow<"secret_scans.list">;
type Candidate = Scan["candidates"][number];
type Advice = Candidate["advice"];

// 探し終えるまで読み直す間隔（ミリ秒）
const POLL_MS = 2_000;
// 推す扱いの並びと見出し。「要らない」は畳む
const ADVICES: readonly { advice: Advice; title: MessageKey }[] = [
  { advice: "copy", title: "screens.secretTransfer.advices.copy" },
  { advice: "login", title: "screens.secretTransfer.advices.login" },
  { advice: "refused", title: "screens.secretTransfer.advices.refused" },
  { advice: "unneeded", title: "screens.secretTransfer.advices.unneeded" },
];
const KIND_KEYS: Record<Candidate["kind"], MessageKey> = { env: "screens.secrets.kinds.env", file: "screens.secrets.kinds.file" };
const REASON_KEYS: Record<Candidate["reason"], MessageKey> = {
  known_tool: "screens.secretTransfer.reasons.known_tool",
  secret_suffix: "screens.secretTransfer.reasons.secret_suffix",
  config_file: "screens.secretTransfer.reasons.config_file",
  ssh_key: "screens.secretTransfer.reasons.ssh_key",
  session_login: "screens.secretTransfer.reasons.session_login",
  name_not_allowed: "screens.secretTransfer.reasons.name_not_allowed",
  cloud_key_not_allowed: "screens.secretTransfer.reasons.cloud_key_not_allowed",
  value_too_long: "screens.secretTransfer.reasons.value_too_long",
  ndf_auth: "screens.secretTransfer.reasons.ndf_auth",
  os_keychain: "screens.secretTransfer.reasons.os_keychain",
  local_setting: "screens.secretTransfer.reasons.local_setting",
  not_secret_like: "screens.secretTransfer.reasons.not_secret_like",
};

type Props = { client: RouteClient<"R14">; io: ScreenIo; returnTo: string };

export function SecretTransfer({ client, io, returnTo }: Props) {
  const { t } = useI18n();
  const { machines } = useContext(SessionFeedContext);
  const [picked, setPicked] = useState<string | null>(null);
  // PC が 1 台なら選ばずに進む
  const machineId = picked ?? (machines.length === 1 ? (machines[0]?.machine_id ?? null) : null);
  return (
    <section className="nd-secret-transfer" data-part="secret-transfer" aria-labelledby="secret-transfer-title">
      <h2 id="secret-transfer-title">{t("screens.secretTransfer.title")}</h2>
      <p className="nd-note">{t("screens.secretTransfer.lead")}</p>
      {machines.length === 0 ? <p className="nd-note">{t("screens.secretTransfer.noMachine")}</p> : null}
      {machines.length > 1 ? (
        <SelectField
          label={t("screens.secretTransfer.machine")}
          value={machineId ?? ""}
          onChange={(value) => setPicked(value === "" ? null : value)}
          options={[{ value: "", label: t("screens.secretTransfer.pickMachine") }, ...machines.map((m) => ({ value: m.machine_id, label: m.name }))]}
        />
      ) : null}
      {machineId === null ? null : <ScanPanel key={machineId} {...{ client, io, returnTo, machineId }} />}
    </section>
  );
}

function ScanPanel({ client, io, returnTo, machineId }: Props & { machineId: string }) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R14", Scan[]> => ({ reads: [{ op: "secret_scans.list", item: { machine_id: machineId } }], offline: "unreadable", returnTo, select: (parts) => rowsOf<Scan>(parts["secret_scans.list"]) }),
    [machineId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const scans = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  // 新しい順に返る。最新の 1 つだけを出す
  const latest = scans?.[0] ?? null;
  usePollWhile(read.reload, latest?.state === "requested", POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.secretTransfer.failed", reload: read.reload });
  const online = io.online();
  const scan = () => action.run("secret_scans.create", {}, { ids: { machine_id: machineId } }, "screens.secretTransfer.requested");
  return (
    <div data-part="secret-scan">
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      <Button onClick={scan} needsConnection={!online} disabled={action.busy || latest?.state === "requested"}>
        {t(latest === null ? "screens.secretTransfer.scan" : "screens.secretTransfer.rescan")}
      </Button>
      {scans === null ? <p className="nd-note">{t(online ? "common.loading" : "state.offlineNotCached")}</p> : null}
      {latest?.state === "requested" ? <WorkingNote label={t("screens.secretTransfer.waiting")} /> : null}
      {latest?.state === "scanned" ? <Candidates candidates={latest.candidates} /> : null}
    </div>
  );
}

function Candidates({ candidates }: { candidates: readonly Candidate[] }) {
  const { t } = useI18n();
  if (candidates.length === 0) return <p className="nd-note">{t("screens.secretTransfer.none")}</p>;
  return (
    <>
      {ADVICES.map(({ advice, title }) => {
        const rows = candidates.filter((c) => c.advice === advice);
        if (rows.length === 0) return null;
        const list = (
          <ul className="nd-secret-candidates">
            {rows.map((c, i) => (
              <CandidateRow key={`${c.location}#${c.name ?? c.tool ?? i}`} candidate={c} />
            ))}
          </ul>
        );
        const heading = t(title, { count: rows.length });
        return (
          <div key={advice} data-advice={advice}>
            {advice === "unneeded" ? (
              <details>
                <summary>{heading}</summary>
                {list}
              </details>
            ) : (
              <>
                <h3>{heading}</h3>
                {list}
              </>
            )}
          </div>
        );
      })}
    </>
  );
}

function CandidateRow({ candidate }: { candidate: Candidate }) {
  const { t, locale } = useI18n();
  const label = candidate.name ?? (candidate.tool === null ? t("screens.secretTransfer.unnamed") : t("screens.secretTransfer.toolLogin", { tool: candidate.tool }));
  return (
    <li data-candidate={candidate.name ?? candidate.location}>
      <span className="nd-secret-candidate-name">{label}</span>
      <span>{t(KIND_KEYS[candidate.kind])}</span>
      <code>{candidate.location}</code>
      {candidate.bytes === null ? null : <span>{t("screens.secretTransfer.bytes", { bytes: formatNumber(candidate.bytes, locale) })}</span>}
      <span>{t(REASON_KEYS[candidate.reason])}</span>
    </li>
  );
}
