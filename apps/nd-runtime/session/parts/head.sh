# セッションのコンテナの中の手順（docs/nd-factory/detail/session-containers.md の「セッションのコンテナ」）。nd ランタイムが docker exec か、
# 一時のコンテナで打つ。どれも、2 回打っても同じ結果になる。失敗の種類は終了コードで返す（session-containers.ts の EXIT_CODES）
set -euo pipefail

work=${ND_WORK:-/work}
relay=${ND_RELAY:-/nd-relay}
# シークレットを置く、メモリの上の置き場（session-secrets.ts の SECRETS_TMPFS）。止めると消える
secrets=${ND_SECRETS:-/run/nd-secrets}
fail() { echo "$2" >&2; exit "$1"; }
clone_dir() { echo "$work/${1##*/}"; }
# コンテナの起動のたびに nd ランタイムが置く、イメージの版の配布物
image_runtime=${ND_IMAGE_RUNTIME:-/opt/nd-session/nd-runtime.mjs}
# nd ランタイムの配布物のコマンドを打つ。hook と同じ写しを先に使うので、nd ランタイムを更新すると、動いているコンテナでも新しい版になる。
# 写しが無いか、壊れていて版を答えなければ、イメージの版を使う。中身の無い写しは何もせずに終了コード 0 で終わるので、終了コードでは見分けない
# （docs/nd-factory/detail/machine-conversations.md の「壊れた写しからの戻り」）
run_runtime() {
  local runtime
  for runtime in "$work/.nd/home/.local/state/nd-runtime/nd-runtime.mjs" "$image_runtime"; do
    [ -z "$(node "$runtime" --version 2> /dev/null < /dev/null)" ] || exec node "$runtime" "$@"
  done
  fail 1 "$1 を実行できません。コンテナの中の nd ランタイムの写しと、イメージの版（$image_runtime）のどちらも動きません。セッションを再起動してください"
}
wrapper=session
# 入っている NDF が受ける `ndf supervisor` の名前。12.4.0 より前の版は queue だけを知り、知らない名前には何もせずに終了コード 2 を返す
supervisor_name() {
  local code=0
  ndf supervisor --status > /dev/null 2>&1 || code=$?
  if [ "$code" = 2 ]; then echo queue; else echo supervisor; fi
}
