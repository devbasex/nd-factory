// 開いた直後の描画の前に、端末に控えた配色テーマを <html data-theme> に付ける（docs/nd-factory/detail/web-foundation.md の「配色テーマ」）。
// フロントの束ねより先に動かすため、scripts/theme-boot-plugin.ts が型を消した 1 つのスクリプトにして <head> の先頭から読む。
// 書き出しも import も持たない。キーの名前は color-theme.ts の THEME_KEY と同じで、知らない値は CSS に当たる組が無く標準で出る
{
  try {
    const theme = window.localStorage.getItem("nd-theme");
    if (theme !== null && theme !== "standard" && /^[a-z]+(-[a-z]+)*$/.test(theme)) document.documentElement.setAttribute("data-theme", theme);
  } catch {
    // 読めない端末（プライベートの窓など）では標準で出し、アカウントの設定を読んでから合わせる
  }
}
