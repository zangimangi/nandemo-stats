# なんでも統計（静的版）

自分でダッシュボードを作ってメトリクスを管理できるブラウザアプリ。
Muse上のSpace「なんでも統計」の現行仕様を、静的ブラウザアプリとして実装したもの。

- 公開用フォルダ: `docs/`（GitHub Pages の /docs 公開想定）
- データ保存: ブラウザの localStorage（キー `nandemo-stats-v1`、単一JSON）
- バージョン: v1.13

## 構成

- `docs/index.html` / `docs/style.css` / `docs/app.js`（ビルド不要、外部依存なし、グラフは自前SVG描画）
- `docs/manifest.json` / `docs/icon.svg` / `docs/icon-180.png`（apple-touch-icon）/ `docs/icon-192.png` / `docs/icon-512.png`（manifest用）
