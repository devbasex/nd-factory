# 接続の確認のコマンドの案内。ミッションシナリオは、フィーチャートグル mission_scenarios が On のときだけ置いてある
secret_check_guide() {
  [ -s "$mission" ] && [ -d "$scenarios" ] || return 0
  echo '- nd-secret-check <ツールの ID> は、このセッションに渡されたシークレットで相手のサービスにつながるかを確かめる（ID は引数なしで打つと出る）。出るのは結果の種類と番号か語だけで、unverified は「値が違う」ことではない。'
}
tell_secret_check() {
  secret_check_guide
}
