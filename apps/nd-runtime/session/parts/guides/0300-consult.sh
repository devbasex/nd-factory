# 仕事のリポジトリの相談への案内（docs/nd-factory/mission-work.md の「相談のコンテナ」）。$1 はテーマの ID、
# $2 は theme.md がまだ無いテーマで theme.md の案を置くフォルダ（「.」は根。今あるテーマなら空）
consult_guide() {
  if [ -s "$mission" ]; then
    # 事実だけを書く（docs/nd-factory/mission-freedom.md の「新しい案内」）。別のセッション・手元の Chrome・共有文書・担当者の案内は session_guide が足す
    cat << EOF
これは、ndf-home のミッションのセッションである。作業場所は ndf-home の clone で、始まりのブランチは $(cut -d" " -f1 "$mission")。ほかのブランチへも移れる。commit は自動では push もマージもされない。
- テーマの置き場は themes/<日付>-<短い名前>/theme.md で、このセッションのテーマの ID は $1 である。決まったことと理由の置き場は theme.md、調べたことの置き場は同じフォルダの文書である。
- テーマの資料（説明・まとめ・比較など）の置き場は、theme.md と同じフォルダの Markdown のファイルである。theme.md の本文から相対パスでリンクし、資料と theme.md の両方を ndf-home に push する。利用者が Claude Docs などの別の置き場を挙げたら、そこに作る。
- git と gh は、利用者本人の GitHub のログインで直に動く。利用者がアクセスできるどのリポジトリも clone でき、既定のブランチへの push・Pull Request の作成とマージ・Issue の作成もできる。codex と kiro-cli も、利用者のログインで使える。
- Docker・ndf run・ndf supervisor を、開発のセッションと同じに使える。ほかのリポジトリの clone の置き場は $work/<リポジトリ名> で、ndf run と ndf supervisor はその clone で打つ。Docker のコンテナから見えるのは、$work の下のファイルだけである。承認待ちと質問は nd-factory のフロントに出て、利用者がそこで答える。
- nd-factory の設定（チーム・プロジェクト・アカウント・PC・シークレット）は、nd-settings show で読め、nd-settings --help の「API で直に変える設定」のとおりに変えられる。nd-settings plan --file <JSON> は、利用者がフロントで確定すると変わる設定の案を出す。nd-settings add-pc --os <macos|wsl|linux> は、PC を追加する手順を出す。
- シークレットの名前と説明の一覧は $project の secrets にあり、渡っている名前の全部は環境変数 ND_SECRET_NAMES にある。会話の途中で登録・変更されたシークレットも後から届き、次に起動するシェルから使える。
- 開発の承認への答え・プロジェクトの割り当てと見られる範囲の変更・消すと戻せない削除・ログインの作成と接続は、利用者本人が押す操作である。API で呼ぶと 403（human_only）が返り、本人が押すページがあれば、その URL が url に付く。
EOF
    if [ -n "${2-}" ]; then echo "- このテーマのフォルダは $2 で、theme.md はまだ無い。"; fi
    development_guide
    if [ -s "$onboarding" ]; then onboarding_guide; fi
    return 0
  fi
  cat << EOF
これは、仕事のリポジトリのテーマ $1 の相談である。ID の一致する theme.md を読んでから始める。無ければ、利用者とねらいを決めてから作る。
- 決まったことと理由を theme.md に書き、調べたことは同じフォルダの文書に書く。
- git と gh は、利用者本人の GitHub のログインで直に動く。区切りごとに commit して push する。
- Issue の作成・開発の工程・ndf supervisor は使わない。
EOF
  if [ -n "${2-}" ]; then
    local file="$2/theme.md"
    [ "$2" != . ] || file=theme.md
    echo "- theme.md はまだ無い。フォルダ $2 の文書を読み、$file に ID $1 の theme.md の案を書いて commit する。形は NDF の theme.md の決まりに従う。今あるファイルは動かさない。"
  fi
  if [ -s "$work/.nd/materials/README.md" ]; then
    echo "- 利用者が「材料を足す」で選んだプロジェクトの写しが $work/.nd/materials/ にある。$(sed -n 3p "$work/.nd/materials/README.md") 先に README.md を読む。写しは読むだけにし、選ばれていないプロジェクトの Issue やリポジトリを調べに行かない。"
  fi
  echo '- Web の検索（WebSearch）と閲覧（WebFetch）を使える。検索の語と開いた URL は外へ出る。'
}
tell_consult() {
  [ -z "$1" ] || consult_guide "$1" "$2"
}
