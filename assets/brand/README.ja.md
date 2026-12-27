# yoyou ブランドアセット

yoyou のシンボルは、一筆の流れで描いた「跳ぶ狐」。

## ファイル

- `favicon/favicon.svg` — シンボル本体（ベクターマスター、viewBox 512×512）
- `favicon/favicon-16.png`、`favicon-32.png`、`favicon-48.png`、`favicon.ico` — favicon（インク色・透過）
- `icons/app-icon-192.png`、`app-icon-512.png`、`apple-touch-icon.png` — 濃色背景に白シンボル
- `icons/maskable-icon-192.png`、`maskable-icon-512.png` — セーフゾーン広めの maskable アイコン
- `png/logo-black.png` — インク色シンボル（透過）
- `png/logo-white.png` — 白シンボル（透過）
- `png/logo-dark.png` — 濃色背景に白シンボル
- `brand.json` — 色と形状の定義

## 3D マスコット

[yoyou.blend](3d/yoyou.blend) は紙飛行機に乗るキツネの Blender 5.2 用シーン。1〜150 フレームを 30 fps で再生すると 5 秒で一周する。キツネと紙飛行機はコレクション 05 の `Flight` を親にして一緒に動く。キツネだけを表示するには、01〜04 を残し、`Glider` 以下のオブジェクトと 06〜07 を非表示にする。ランディングページ用の [WebP と MP4 の書き出し手順](../../apps/landing/README.md) も参照。

## 色

- Ink: `#17191D`
- White: `#FFFFFF`
- Dark background: `#0E1013`

## 使い方

- シンボルを引き伸ばしたり、回転させたり、輪郭を変えたりしない。
- 周囲に狐の耳の高さ以上の余白を空ける。
- 明るい背景ではインク色版、暗い背景では白版を使う。
