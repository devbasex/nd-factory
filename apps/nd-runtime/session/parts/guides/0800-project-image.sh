# プロジェクトのイメージを用意できず、共通のイメージで始めた理由（project-images.md の「組み立ての失敗」）。nd ランタイムが始めるたびに root で置き、用意できれば消す
project_image=${ND_PROJECT_IMAGE:-/opt/nd-session/project-image.json}
project_image_guide() {
  [ -s "$project_image" ] || return 0
  jq -r '"- このセッションは、プロジェクトの Dockerfile のイメージを用意できず、共通のイメージで始まった（理由: \(.code)）。Dockerfile で足した道具は入っていない。直すときは Dockerfile を直す Issue を出す。" + (if .text == "" then "" else "理由の詳しい中身:\n" + .text end)' "$project_image" 2> /dev/null || true
}
tell_project_image() {
  with_tools "$1" || return 0
  project_image_guide
}
