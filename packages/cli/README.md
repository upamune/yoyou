# @upamune/yoyou

[yoyou](https://github.com/upamune/yoyou) の CLI と MCP サーバー。
yoyou は自分の Cloudflare アカウントに立てる小さなホスティング基盤で、HTML と JS のフォルダを
`yoyou deploy` すると `https://<site>.<自分のドメイン>/` として公開される。

この CLI は yoyou の管理 API のクライアントなので、先に自分の yoyou を立てておく必要がある
（[docs/SETUP.md](https://github.com/upamune/yoyou/blob/main/docs/SETUP.md)）。

## 要件

[Node.js](https://nodejs.org/) 24（24.2 以上）。起動の判定に `import.meta.main` を使うため。

## インストール

```bash
npm install -g @upamune/yoyou    # yoyou コマンドを入れる
npx @upamune/yoyou --help        # 入れずに使う
```

安定版は 0.1.1 から GitHub Actions で公開し、[npm の Provenance](https://docs.npmjs.com/viewing-package-provenance/) を付けている。
[npm のパッケージページ](https://www.npmjs.com/package/@upamune/yoyou) で、公開に使ったコミットとワークフローを確認できる。

## 使い方

```bash
yoyou login --api https://api.example.com    # トークンを ~/.config/yoyou/config.json に保存
yoyou deploy ./site lunch                     # → https://lunch.example.com/
yoyou init                                    # エージェント用のスキルと .mcp.json を置く
yoyou mcp                                     # MCP サーバー（stdio）
```

`yoyou init` が置く `.mcp.json` は `npx -y @upamune/yoyou@<版> mcp` で MCP サーバーを起動する。
版は CLI と同じに固定されるので、CLI を上げたら `yoyou init --force` で書き直す。

コマンド・環境変数・MCP のツールの詳細は
[docs/CLI.md](https://github.com/upamune/yoyou/blob/main/docs/CLI.md)。

## ライセンス

MIT
