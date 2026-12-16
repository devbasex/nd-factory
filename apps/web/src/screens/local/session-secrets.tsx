import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ListRow, RouteReply } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";

// 始める・再開するセッションに渡すシークレットの一覧と選択（docs/nd-factory/detail/secrets.md の「始める画面」）。値は読めないので、名前と置き場だけを出す

type SecretRow = ListRow<"session_secrets.list">;
type SecretsClient = { call(name: "session_secrets.list", items: readonly [{ project_id: string; repository: string }]): Promise<RouteReply<"session_secrets.list">> };
/** 読めた一覧。読めなければ unread */
type ReadSecrets = readonly SecretRow[] | "unread";
type Place = { readonly project_id: string; readonly repository: string };

const HOLDER_KEYS: Record<SecretRow["holder"], MessageKey> = { user: "local.start.secrets.holders.user", project: "local.start.secrets.holders.project", team: "local.start.secrets.holders.team" };

async function readSecrets(client: SecretsClient, { project_id, repository }: Place): Promise<ReadSecrets> {
  const reply = await client.call("session_secrets.list", [{ project_id, repository }]).catch(() => null);
  const first = reply?.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
  return first?.ok === true ? (first.items ?? []) : "unread";
}

/** 送る secret_ids。画面で「渡す」と出したものと、選んだもの。一覧を読めないか、当たるものが無ければ省く */
function secretValues(secrets: ReadSecrets, asked: ReadonlySet<string>): { secret_ids?: string[] } {
  if (secrets === "unread" || secrets.length === 0) return {};
  return { secret_ids: secrets.filter((s) => s.has_value && (s.delivery === "always" || asked.has(s.secret_id))).map((s) => s.secret_id) };
}

type Choice = {
  /** まだ読んでいる */
  readonly reading: boolean;
  readonly values: { secret_ids?: string[] };
  readonly part: ReactNode;
};

/** 選んだプロジェクトとリポジトリに渡るシークレットを読み、選ぶ欄を作る */
export function useSecretChoice(client: SecretsClient, projectId: string | undefined, repository: string, online: boolean): Choice {
  const key = projectId === undefined || repository === "" || !online ? "" : `${projectId} ${repository}`;
  const [read, setRead] = useState<{ key: string; secrets: ReadSecrets }>({ key: "", secrets: [] });
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (key === "") return;
    let alive = true;
    setAsked(new Set());
    const [project_id = "", repo = ""] = key.split(" ");
    void readSecrets(client, { project_id, repository: repo }).then((secrets) => alive && setRead({ key, secrets }));
    return () => {
      alive = false;
    };
  }, [client, key]);
  const reading = key !== "" && read.key !== key;
  const secrets = read.key === key ? read.secrets : [];
  return { reading, values: secretValues(secrets, asked), part: <SecretChoices secrets={secrets} asked={asked} onAsk={setAsked} /> };
}

type ChoicesProps = { secrets: ReadSecrets; asked: ReadonlySet<string>; onAsk: (asked: ReadonlySet<string>) => void };

/** 渡る名前と置き場・選ぶもの・値の無い名前。当たるものが無ければ何も出さない */
function SecretChoices({ secrets, asked, onAsk }: ChoicesProps) {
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
  const toggle = (id: string) => onAsk(new Set(asked.has(id) ? [...asked].filter((a) => a !== id) : [...asked, id]));
  const label = (s: SecretRow) => `${s.name} ・ ${t(HOLDER_KEYS[s.holder])}`;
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

type Resume = {
  /** 渡るシークレットを読んでいる */
  readonly reading: boolean;
  readonly press: (container: Place & { readonly consultation: object | null }) => void;
  readonly dialog: ReactNode;
};

/** 再開の口。当たるシークレットが無いか、シークレットを渡さない相談なら、そのまま再開する。あれば渡るものを出して確かめる */
export function useResume(client: SecretsClient, send: (values: { secret_ids?: string[] }) => void): Resume {
  const { t } = useI18n();
  const [reading, setReading] = useState(false);
  const [asking, setAsking] = useState<ReadSecrets | null>(null);
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const press = ({ consultation, ...place }: Place & { readonly consultation: object | null }) => {
    if (consultation !== null) return send({});
    setReading(true);
    void readSecrets(client, place).then((secrets) => {
      if (!alive.current) return;
      setReading(false);
      if (secrets.length === 0) return send({});
      setAsked(new Set());
      setAsking(secrets);
    });
  };
  const confirm = () => {
    if (asking === null) return;
    setAsking(null);
    send(secretValues(asking, asked));
  };
  const dialog =
    asking === null ? null : (
      <ConfirmDialog open title={t("local.start.secrets.resumeTitle")} body={t("local.start.secrets.resumeBody")} confirmLabel={t("local.control.resume")} onConfirm={confirm} onClose={() => setAsking(null)}>
        <SecretChoices secrets={asking} asked={asked} onAsk={setAsked} />
      </ConfirmDialog>
    );
  return { reading, press, dialog };
}
