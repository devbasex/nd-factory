import { useI18n } from "../../i18n/context.ts";
import { RegisterStep } from "../shared/refusal-next-step.tsx";

/** 登録の無いリポジトリの引継ぎ文書の写しを残さなかった数と理由と、登録の案内（docs/nd-factory/detail/session-handoffs.md の「写しの決まり」） */
export function UnregisteredHandoffsNote({ count, projectId }: { count: number; projectId: string }) {
  const { t } = useI18n();
  return (
    <div role="status" data-part="control-unregistered-handoffs">
      <p>{t("local.control.unregisteredHandoffs.title", { count })}</p>
      <p>{t("local.control.unregisteredHandoffs.next")}</p>
      <p>
        <RegisterStep projectId={projectId} />
      </p>
    </div>
  );
}
