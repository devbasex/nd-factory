# 仕事のリポジトリが今も private か（design.md の I38）。確かめられなければ止める
must_be_private() {
  local visibility
  visibility=$(gh api "repos/$1" --jq .visibility 2>&1) || fail 17 "$visibility"
  [ "$visibility" = private ] || fail 17 "$1 は private ではありません（$visibility）"
}
# GitHub のログインと、リポジトリ $1 への書き込みの権限があるか
must_be_writable() {
  local allowed
  gh auth token --hostname github.com > /dev/null 2>&1 || fail 10 "GitHub にログインしていません"
  allowed=$(gh api "repos/$1" --jq .permissions.push 2>&1) || {
    case "$allowed" in *"HTTP 401"*) fail 10 "$allowed" ;; *"HTTP 404"* | *"HTTP 403"*) fail 11 "$allowed" ;; *) fail 1 "$allowed" ;; esac
  }
  [ "$allowed" = true ] || fail 11 "$1 への書き込みの権限がありません"
}
# コミットに書く名前とメールアドレス（タブ区切り）。GitHub のログインのもので、アドレスは GitHub の非公開用のもの
identity() { gh api user --jq '[.name // .login, "\(.id)+\(.login)@users.noreply.github.com"] | @tsv'; }
# $1 のコミット $2 をブランチ $3 へ push する。進んでいるブランチを上書きしない。理由の分からない失敗は $4 で返す
push_to() {
  local out
  out=$(quiet_git -C "$1" push origin "$2:refs/heads/$3" 2>&1) || {
    case "$out" in *"[remote rejected]"*) fail 20 "$out" ;; *"[rejected]"*) fail 19 "$out" ;; *"403"*) fail 11 "$out" ;; *) fail "$4" "$out" ;; esac
  }
}
