import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { elementName } from "../documents/element-pick.ts";
import { type AttachedElement, elementLine } from "./attached-elements.ts";

/** 入力欄の上に並べる、添えた要素。押すと、AI に渡す行をそのまま読める */
export function AttachedElements({ elements, remove }: { elements: readonly AttachedElement[]; remove: (index: number) => void }) {
  const { t } = useI18n();
  if (elements.length === 0) return null;
  return (
    <ul className="nd-attached-elements" aria-label={t("local.message.element.list")}>
      {elements.map((element, i) => (
        <li key={`${i} ${element.selector}`}>
          <details>
            <summary>{elementName(t, element)}</summary>
            <pre tabIndex={0}>{elementLine(element, i)}</pre>
          </details>
          <Button onClick={() => remove(i)}>
            <span aria-hidden="true">×</span>
            <span className="nd-visually-hidden">{t("local.message.element.remove", { name: elementName(t, element) })}</span>
          </Button>
        </li>
      ))}
    </ul>
  );
}
