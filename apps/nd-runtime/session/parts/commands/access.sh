# 認証ボリュームだけをマウントした一時のコンテナで、GitHub のログインと、リポジトリへの書き込みの権限を確かめる
access)
  must_be_writable "$2"
  [ "${3-}" != private ] || must_be_private "$2"
  ;;
