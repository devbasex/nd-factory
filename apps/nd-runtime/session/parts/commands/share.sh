# root の一時のコンテナで、作業場所をサイドカーの中の 1000 番の利用者にも読み書きできるようにする（session-containers.md の「中の利用者の番号」）。
# rootless の Docker は、中の 1000 番を外の 100999 番（subuid の始まり 100000 + 1000 - 1）にする。PC の Docker が番号を置き換えていて範囲を変えたときは、nd ランタイムがその番号を $2 で渡す（sidecar-ids.ts）。後から作るファイルにも効くよう、ディレクトリに既定の ACL を付ける。
# グループの権限が無いもの（600 の鍵など）は、持ち主だけのものとみなして変えない。認証情報のある .nd にも付けない
share)
  inner=${2:-100999}
  acl=u:1000:rwX,u:$inner:rwX
  find "$work" -path "$work/.nd" -prune -o -type d -perm /070 -exec setfacl -P -m "$acl,d:u:1000:rwX,d:u:$inner:rwX" {} + -o -type f -perm /070 -exec setfacl -P -m "$acl" {} +
  ;;
