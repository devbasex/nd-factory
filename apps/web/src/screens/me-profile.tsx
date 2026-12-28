import { CONVERSATION_LANGUAGES, type ConversationLanguage } from "@nd-factory/contracts/values";
import { useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { useUnsaved } from "../ui/draft.ts";
import { SelectField } from "../ui/select-field.tsx";
import { TextField } from "../ui/text-field.tsx";
import { ThemePicker } from "./frame/theme-choice.tsx";
import type { MeProps, SelfRow } from "./me.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// R14 設定の「アカウント」の一般の項目にある、呼び名・言語・対話の言語・時刻帯・配色テーマの欄

export const LOCALES: readonly { value: SelfRow["locale"]; key: MessageKey }[] = [
  { value: "ja", key: "screens.me.locales.ja" },
  { value: "en", key: "screens.me.locales.en" },
];

// 対話の言語の表示の名前は、フロントの表示の言語で Intl から引く（言語を足すときに翻訳のファイルを書き換えない）
const conversationLanguageLabel = (locale: SelfRow["locale"], language: ConversationLanguage): string => new Intl.DisplayNames([locale], { type: "language", fallback: "code" }).of(language) ?? language;

// 時刻帯の一覧はブラウザーの IANA の名前。UTC と保存済みの名前は、一覧に無くても選べるようにする
const timeZonesWith = (current: string): string[] => [...new Set(["UTC", current, ...Intl.supportedValuesOf("timeZone")])];

type ProfileProps = Pick<MeProps, "client" | "io" | "onSettings"> & { row: SelfRow; returnTo: string; reload: () => void };

export function Profile({ row, client, io, returnTo, onSettings, reload }: ProfileProps) {
  const { t, locale: shown } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });
  const online = io.online();
  const [name, setName] = useState(row.display_name);
  const [locale, setLocale] = useState(row.locale);
  const [conversationLanguage, setConversationLanguage] = useState(row.conversation_language);
  const [timeZone, setTimeZone] = useState(row.time_zone);
  const [errors, setErrors] = useState<FieldErrors>({});
  // 読み直して版が変わったら、欄をサーバーの値へ戻す
  useEffect(() => {
    setName(row.display_name);
    setLocale(row.locale);
    setConversationLanguage(row.conversation_language);
    setTimeZone(row.time_zone);
  }, [row.version, row.display_name, row.locale, row.conversation_language, row.time_zone]);
  useUnsaved(locale !== row.locale || conversationLanguage !== row.conversation_language || timeZone !== row.time_zone);
  const zones = useMemo(() => timeZonesWith(row.time_zone), [row.time_zone]);

  const save = () => {
    const values = { display_name: name, locale, conversation_language: conversationLanguage, time_zone: timeZone };
    const invalid = fieldErrorsOf(checkFields("users.update", values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    action.run("users.update", values, { ids: {}, check: { version: row.version } }, "screens.me.profile.saved", () =>
      onSettings?.({ locale, timeZone, conversationLanguage }),
    );
  };

  return (
    <section data-part="profile">
      <ActionNotes action={action} online={online} />
      <TextField label={t("fields.users_update.display_name.label")} value={name} onChange={setName} errorKey={errors["display_name"]} saved={row.display_name} />
      <SelectField
        label={t("fields.users_update.locale.label")}
        value={locale}
        options={LOCALES.map((l) => ({ value: l.value, label: t(l.key) }))}
        onChange={(v) => setLocale(v as SelfRow["locale"])}
      />
      <SelectField
        label={t("fields.users_update.conversation_language.label")}
        value={conversationLanguage}
        options={CONVERSATION_LANGUAGES.map((language) => ({ value: language, label: conversationLanguageLabel(shown, language) }))}
        onChange={(v) => setConversationLanguage(v as ConversationLanguage)}
      />
      <SelectField
        label={t("fields.users_update.time_zone.label")}
        value={timeZone}
        options={zones.map((zone) => ({ value: zone, label: zone }))}
        onChange={setTimeZone}
      />
      <p>
        <Button needsConnection={!online && io.device === null} disabled={action.busy} onClick={save}>
          {t("screens.me.profile.save")}
        </Button>
      </p>
      <AskDialog action={action} />
      {/* 配色テーマは選んだらすぐ出して保存するので、上の「設定を保存する」に含めない */}
      <ThemePicker />
    </section>
  );
}
