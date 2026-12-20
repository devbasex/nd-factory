import { COLOR_THEMES, type ColorTheme } from "@nd-factory/contracts/values";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { showTheme, useShownTheme } from "../../ui/color-theme.ts";
import { SelectField } from "../../ui/select-field.tsx";
import { announceWritten } from "../shared/stale-reads.ts";

// 配色テーマの選び（docs/nd-factory/detail/web-foundation.md の「配色テーマ」）。設定の「アカウント」の「一般」とアカウント欄の 2 か所に同じ欄を出し、
// どちらもアカウントの設定の同じ値（users.update の color_theme）を変える。選んだらすぐ出し、保存のボタンも確認も出さない（元に戻せる操作）。
// 保存は、今のアカウントの設定と版を users.get で読み直してから users.update を直に送る。ほかの欄は読んだ値のまま送るので変わらない。
// 端末の送る列（write.ts）に置かないのは、後の送信で断られたときに、どの選びが断られたかが分からず、前のテーマへ戻せないため。
// 版で照らすので、届いたかが分からずに選び直しても 2 回は書かれない。
// 保存できなければ、前に保存できたテーマへ戻して理由を出す。続けて選んだときは前の保存を待ってから送り、版の食い違いを作らない

type Note = { key: MessageKey; reason?: MessageKey; alert: boolean };

type ThemeChoice = {
  theme: ColorTheme;
  choose: (theme: ColorTheme) => void;
  note: Note | null;
};

const ThemeContext = createContext<ThemeChoice | null>(null);

type Reply = Awaited<ReturnType<RouteClient<"R14">["call"]>>;

// 1 件の要素の結果。断られたか届かなければ、理由のコード
function oneOf(reply: Reply | null): { ok: true; item: unknown } | { ok: false; reason: string } {
  if (reply?.kind !== "response") return { ok: false, reason: "unavailable" };
  if (!reply.result.ok) return { ok: false, reason: reply.result.reason };
  const first = reply.result.results[0];
  if (first === undefined) return { ok: false, reason: "unavailable" };
  return first.ok ? { ok: true, item: first.item } : { ok: false, reason: first.reason };
}

/** アカウントの設定の配色テーマを保存する口を、サインインの間に 1 つだけ置く。client は設定（R14）のクライアント */
export function ThemeProvider({ client, io, children }: { client: RouteClient<"R14">; io: ScreenIo; children: ReactNode }) {
  const theme = useShownTheme();
  const [note, setNote] = useState<Note | null>(null);
  // 前に保存できたテーマ（戻す先）と、待っている保存の並びと数
  const saved = useRef<ColorTheme>(theme);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef(0);
  const sending = useRef(0);
  // 保存を待っていない間に出たテーマ（起動がアカウントの設定から出したテーマなど）は、保存済みの値である
  useEffect(() => {
    if (sending.current === 0) saved.current = theme;
  }, [theme]);

  const save = useCallback(
    async (next: ColorTheme, turn: number): Promise<void> => {
      const revert = (reason: MessageKey) => {
        if (turn !== latest.current) return;
        showTheme(saved.current);
        setNote({ key: "screens.me.theme.reverted", reason, alert: true });
      };
      if (!io.online()) return revert("common.needsConnection");
      const read = oneOf(await client.call("users.get", [{}]).catch(() => null));
      if (!read.ok) return revert(reasonKey(read.reason));
      const { display_name, locale, conversation_language, time_zone, version } = read.item as OneItem<"users.get">;
      const written = oneOf(await client.call("users.update", [{ display_name, locale, conversation_language, time_zone, color_theme: next, version }]).catch(() => null));
      if (!written.ok) return revert(reasonKey(written.reason));
      saved.current = next;
      // 開いている設定の読み出し（版と値）を読み直す
      announceWritten("users.update");
      if (turn === latest.current) setNote({ key: "screens.me.theme.saved", alert: false });
    },
    [client, io],
  );

  const choose = useCallback(
    (next: ColorTheme) => {
      const turn = latest.current + 1;
      latest.current = turn;
      sending.current += 1;
      showTheme(next);
      setNote(null);
      queue.current = queue.current.then(() => save(next, turn)).finally(() => {
        sending.current -= 1;
      });
    },
    [save],
  );

  const value = useMemo(() => ({ theme, choose, note }), [theme, choose, note]);
  return <ThemeContext value={value}>{children}</ThemeContext>;
}

/** 配色テーマの欄。保存の口が無い（ダミー・サインインの前）ときは、端末にだけ控える */
export function ThemePicker() {
  const { t } = useI18n();
  const shown = useShownTheme();
  const choice = useContext(ThemeContext);
  const theme = choice?.theme ?? shown;
  const note = choice?.note ?? null;
  return (
    <div data-part="color-theme">
      <SelectField
        label={t("fields.users_update.color_theme.label")}
        value={theme}
        options={COLOR_THEMES.map((value) => ({ value, label: t(`screens.me.theme.names.${value}`) }))}
        onChange={(value) => (choice === null ? showTheme(value as ColorTheme) : choice.choose(value as ColorTheme))}
      />
      {note === null ? null : (
        <p className="nd-note" role={note.alert ? "alert" : "status"}>
          {t(note.key, note.reason === undefined ? {} : { reason: t(note.reason) })}
        </p>
      )}
    </div>
  );
}
