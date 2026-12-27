# 受け渡しのボリュームの材料の写しを、相談の作業場所の外（$work/.nd/materials。clone の外なので commit に入らない）に置き換える。
# 引数は今回渡すプロジェクトの ID で、ほかのプロジェクト（選ばなくなったか、見えなくなったもの）の写しは残さない
consult-materials)
  shift
  next="$work/.nd/materials.new"
  rm -rf "$next" && mkdir -p "$next" || fail 1 "材料の置き場を作れません"
  for id in "$@"; do
    [[ $id =~ ^prj_[0-9a-f-]+$ ]] || fail 1 "プロジェクトの ID が違います"
    if [ -d "$exchange/materials/$id" ]; then cp -RP "$exchange/materials/$id" "$next/$id"; else mkdir -p "$next/$id"; fi
  done
  rm -rf "$work/.nd/materials" && mv "$next" "$work/.nd/materials" || fail 1 "材料の写しを置き換えられません"
  ;;
