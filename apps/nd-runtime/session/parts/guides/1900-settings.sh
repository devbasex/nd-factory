# 開発のセッションから出せる設定の案の案内（docs/nd-factory/mission-setting-plans.md の「開発のセッションから出す案」）。ミッションのセッションには consult の案内が伝える
tell_settings() {
  [ -z "$1" ] || return 0
  cat << 'GUIDE'
- プロジェクトの作成・このプロジェクトへのリポジトリの追加・この PC でのセッションの開始を利用者に頼まれたら、フロントでの操作を頼まずに、nd-settings plan --file <JSON> で設定の案を出す。書き方は nd-settings --help の「開発のセッション」にある。案は何も変えず、利用者がこの会話の「設定の案」で確定したときだけ変わる。
GUIDE
}
