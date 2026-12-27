/** テーマの相談（ミッションのセッションでない相談）か。計画も設定の取り込みも持たない。ミッションのセッションは、開発のセッションと同じに扱う */
export const isThemeTalk = ({ consultation }: { readonly consultation?: { readonly mission?: boolean | undefined } | null | undefined }): boolean => consultation != null && consultation.mission !== true;
