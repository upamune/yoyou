# @upamune/yoyou

[yoyou](https://github.com/upamune/yoyou) の CLI と MCP サーバー。
yoyou は自分の Cloudflare アカウントに立てる小さなホスティング基盤で、HTML と JS のフォルダを
`yoyou deploy` すると `https://<site>.<自分のドメイン>/` として公開される。

この CLI は yoyou の管理 API のクライアントなので、先に自分の yoyou を立てておく必要がある
（[docs/SETUP.md](https://github.com/upamune/yoyou/blob/main/docs/SETUP.md)）。

## 要件

[Bun](https://bun.sh/) 1.3 以上。コマンドは TypeScript のまま配布していて、Bun で動く（Node.js だけでは動かない）。

## インストール

```bash
bun add -g @upamune/yoyou        # yoyou コマンドを入れる
bunx @upamune/yoyou --help       # 入れずに使う
```

## 使い方

```bash
yoyou login --api https://api.example.com    # トークンを ~/.config/yoyou/config.json に保存
yoyou deploy ./site lunch                     # → https://lunch.example.com/
yoyou init                                    # エージェント用のスキルと .mcp.json を置く
yoyou mcp                                     # MCP サーバー（stdio）
```

`yoyou init` が置く `.mcp.json` は `bunx @upamune/yoyou@<版> mcp` で MCP サーバーを起動する。
版は CLI と同じに固定されるので、CLI を上げたら `yoyou init --force` で書き直す。

コマンド・環境変数・MCP のツールの詳細は
[docs/CLI.md](https://github.com/upamune/yoyou/blob/main/docs/CLI.md)。

## ライセンス

MIT
