# プロジェクトの Dockerfile の案内（docs/nd-factory/detail/project-images.md の「編集のしかた」）。テーマの相談には足さない
dockerfile_guide='- このセッションに OS の道具（apt のパッケージなど）を足すときは、主リポジトリの .ndf/session.Dockerfile（プロジェクトの Dockerfile）を Issue から ndf run で変える。FROM は ${ND_SESSION_IMAGE}（共通のイメージ）か前の段の名前に限り、秘密の値を書かない。Pull Request の前に node "$HOME/.local/state/nd-runtime/nd-runtime.mjs" session-dockerfile で、組み立ての前と同じ守りの検査を打つ。宛て先のブランチに入ると、新しいセッションと次の再開から効く。'
tell_dockerfile() {
  with_tools "$1" || return 0
  printf '%s\n' "$dockerfile_guide"
}
