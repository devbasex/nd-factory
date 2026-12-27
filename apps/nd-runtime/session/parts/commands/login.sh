# 認証ボリュームだけをマウントした一時のコンテナで、NDF の認証のログインの CLI を動かす（machine-auth.md の「フロントからの認証」）。
# URL とコードは出力へ出す。Claude アカウントの認証コードは標準入力の 1 行で受け、引数・環境変数・ファイルに置かない。CLI が無ければ 127
login)
  case "$2" in
  # gh が初めから求める権限（repo・read:org・gist）に、CI の定義を変える Issue を push するための workflow を足す
  github) exec gh auth login --hostname github.com --git-protocol https --web --scopes workflow ;;
  claude-url) exec ndf relay account add "$3" ;;
  claude-code) exec ndf relay account add "$3" --code - ;;
  codex) command -v codex > /dev/null || exit 127 && exec codex login --device-auth ;;
  kiro) command -v kiro-cli > /dev/null || exit 127 && exec kiro-cli login --use-device-flow ;;
  *) exit 2 ;;
  esac
  ;;
