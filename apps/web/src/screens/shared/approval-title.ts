import type { ListRow } from "../../app/operations.ts";
import type { Translator } from "../../i18n/translate.ts";

/** 依頼の題。承認を取り直す依頼には、初めての依頼と見分ける印を頭に付ける（#3721）。前の版が端末に残した写しには reasked が無い */
export const approvalTitle = ({ title, reasked }: Pick<ListRow<"approvals.list">, "title" | "reasked">, t: Translator): string => (reasked === true ? t("screens.approvals.items.reasked", { title }) : title);
