import { type FormEvent, useId, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { useUnsaved } from "../../ui/draft.ts";
import { SelectField } from "../../ui/select-field.tsx";

// 文書の版の選択。版は URL の ref= と API の ref で、branch:<名前>・tag:<名前>・pr:<番号>・commit:<SHA> と書く。無しは設定のブランチの先頭

const KINDS = ["default", "branch", "tag", "pr", "commit"] as const;
type Kind = (typeof KINDS)[number];

function partsOf(ref: string | null): { kind: Kind; value: string } {
  const at = ref?.indexOf(":") ?? -1;
  const kind = KINDS.find((k) => k === ref?.slice(0, at));
  return ref === null || kind === undefined ? { kind: "default", value: "" } : { kind, value: ref.slice(at + 1) };
}

/** タグの版ならタグの名前。ほかは null */
export const tagOf = (ref: string | null): string | null => {
  const { kind, value } = partsOf(ref);
  return kind === "tag" ? value : null;
};

export function DocumentRef({ current, onChoose }: { current: string | null; onChoose: (ref: string | null) => void }) {
  const { t } = useI18n();
  const id = useId();
  const [{ kind, value }, setParts] = useState(() => partsOf(current));
  const opened = partsOf(current);
  // 欄を作り直さずに、選んだ版の外からの変化に合わせる。欄は開いたままにし、押したボタンのフォーカスを失わせない
  const [seen, setSeen] = useState(current);
  const [unfolded, setUnfolded] = useState(current !== null);
  if (seen !== current) {
    setSeen(current);
    setParts(opened);
    if (current !== null) setUnfolded(true);
  }
  useUnsaved(kind !== opened.kind || value !== opened.value);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Pull Request の番号は、# を付けて書いてもよい
    const text = kind === "pr" ? value.trim().replace(/^#/, "") : value.trim();
    onChoose(kind === "default" ? null : `${kind}:${text}`);
  };
  return (
    <details className="nd-docs-ref" open={unfolded}>
      <summary>{t("screens.documents.ref.title")}</summary>
      <form onSubmit={submit}>
        <SelectField
          label={t("screens.documents.ref.kind")}
          value={kind}
          options={KINDS.map((k) => ({ value: k, label: t(`screens.documents.ref.kinds.${k}`) }))}
          onChange={(next) => setParts({ kind: next as Kind, value: "" })}
        />
        {kind === "default" ? null : (
          <div className="nd-field">
            <label htmlFor={id}>{t(`screens.documents.ref.values.${kind}`)}</label>
            <input id={id} value={value} required autoComplete="off" maxLength={255} onChange={(event) => setParts({ kind, value: event.target.value })} />
          </div>
        )}
        <Button type="submit">{t("screens.documents.ref.open")}</Button>
      </form>
    </details>
  );
}
