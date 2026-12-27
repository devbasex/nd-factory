# 認証ボリュームだけをマウントした一時のコンテナで、NDF の認証を 1 つ外す。もう無ければ何もしない。
# 使うセッションが動いている Claude アカウントは、NDF が使用の届けを見て断るので、外さずに 16 を返す
logout)
  case "$2" in
  # 相手の側の取り消しも CLI に任せる。届かなくても、ボリュームからは必ず消す
  github) has_auth github && { timeout 30 gh auth logout --hostname github.com || rm -f "$HOME/.config/gh/hosts.yml"; } >&2 ;;
  codex) has_auth codex && { timeout 30 codex logout || true; rm -f "$HOME/.codex/auth.json"; } >&2 ;;
  # ログアウトだけでは、消した値がデータベースのファイルに残るので、詰め直す
  kiro)
    has_auth kiro && {
      timeout 30 kiro-cli logout || true
      python3 -c 'import sqlite3, sys; c = sqlite3.connect(sys.argv[1], timeout=10, isolation_level=None); c.execute("DELETE FROM auth_kv"); c.execute("VACUUM")' "$kiro_db" || rm -f "$kiro_db"*
    } >&2
    ;;
  claude)
    # 前の削除の残りがあると 1 回目は残りだけを消すので、2 回まで打つ
    for _ in 1 2; do
      has_auth claude "$3" || break
      out=$(ndf relay account remove "$3") || {
        [ "$(jq -r '.cause.kind' <<< "$out" 2> /dev/null)" != refused ] || fail 16 "アカウント $3 を使うセッションが動いています"
        break
      }
    done
    ;;
  *) exit 2 ;;
  esac
  ! has_auth "${@:2}" || fail 1 "認証を外せませんでした"
  ;;
