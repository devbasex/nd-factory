// Release Manifest の置き場（フロントの配信と同じ）のキー（docs/nd-factory/release-channels.md の「通し番号」と「Release Manifest」）。
// 反映の手順に埋め込む検査にも束ねるので、zod を読まない

/** この下のファイルは作った後に変えず、古い版のファイルを消す関数も消さない。最後の通し番号が消えると、番号が戻る */
export const RELEASES_PREFIX = "releases/";
export const RELEASE_CLAIMS_PREFIX = `${RELEASES_PREFIX}claims/`;

/** 通し番号を取った印。中身は releaseClaimSchema */
export const releaseClaimKey = (sequence: number): string => `${RELEASE_CLAIMS_PREFIX}${sequence}.json`;
/** 署名した Release Manifest */
export const releaseManifestKey = (sequence: number): string => `${RELEASES_PREFIX}${sequence}.jws`;

/** 踏み台として残す配布物のファイルの一覧（steppingStoneSchema）。年月日の番号で配る間の反映だけが書くので、番号を替えた後は、最後の年月日の版を指し続ける */
export const STEPPING_STONE_KEY = "downloads/stepping-stone.json";

/** 配っている Chrome の拡張機能のバージョン（`{"version":"…"}`）。フロントのビルドが zip の隣に書く */
export const BROWSER_EXTENSION_VERSION_KEY = "downloads/nd-browser-extension.json";
