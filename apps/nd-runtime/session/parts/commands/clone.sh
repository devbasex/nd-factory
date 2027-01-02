# リポジトリを取得する。途中で止まった取得を、済んだものと取り違えない。サブリポジトリも取得するが、取得できなくても始める。
# $4 はミッションのセッションのブランチ（mission/<セッションの ID>）。初めて取得したときに、取得したブランチから起こして移る。後からは移さない
clone)
  dir=$(clone_dir "$2") branch=${3-} own=${4-}
  # 前の版が、ミッションのセッションの git を GitHub の仲立ちへ向けた設定。作業場所に残るので消す
  git config --global --remove-section url.http://github.localhost:8418/ 2> /dev/null || true
  [ ! -d "$dir" ] || own=
  fetch_repo "$2" "$branch" || fail 12 "git clone が失敗しました"
  [ -z "$own" ] || quiet_git -C "$dir" checkout -q -b "$own" 2>&1 || fail 12 "ブランチ $own を作れませんでした"
  ! open_to_all "$2" || fail 15 "公開リポジトリの .ndf/release.json の queue.authors が all になっています"
  clone_subs
  # docker を使うリポジトリかを答える（使うときだけ、サイドカーを付ける）。プロジェクトの Dockerfile（.ndf/session.Dockerfile）は、セッションのイメージのためのもので数えない
  if git -C "$dir" ls-files -- ':(glob)**/*compose*.y*ml' ':(glob)**/*Dockerfile*' ':(glob)**/*.Dockerfile' ':(exclude).ndf/session.Dockerfile' | grep -q .; then echo "docker: yes"; else echo "docker: no"; fi
  # NDF の設定があるかと、ブランチの候補を答える（新しいセッションのページが使う）
  if [ -n "$(git -C "$dir" ls-files -- .ndf)" ]; then echo "ndf: yes"; else echo "ndf: no"; fi
  # 本人（連携した GitHub のアカウント）の名前。担当の Issue を数えるのに使う。読めなくても始める（#2235）
  login=$(gh api user --jq .login 2> /dev/null) && echo "login: $login" || true
  # ブランチの全部の数。候補は 31 個で切るので、残りの数を出すのに使う
  echo "branches: $(git -C "$dir" for-each-ref --format='%(refname:lstrip=3)' refs/remotes/origin | grep -cvx HEAD || true)"
  git -C "$dir" for-each-ref --sort=-committerdate --count=31 --format='branch: %(refname:lstrip=3)' refs/remotes/origin | grep -vx 'branch: HEAD' || true
  ;;
