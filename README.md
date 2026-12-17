# Live translation / リアルタイム翻訳

[![Deploy to Cloudflare][cloudflare-button]][cloudflare-deploy]

[cloudflare-button]: https://deploy.workers.cloudflare.com/button
[cloudflare-deploy]: https://deploy.workers.cloudflare.com/?url=https://github.com/kou029w/live-translate

Gemini Live API で話した言葉を字幕にする。「共有」で URL と QR コードを出し、開いた人と字幕を同期して直せる。

- 字幕は y-webrtc でブラウザー間を直接同期する
- 部屋の秘密は URL の `#` 以降にだけ置く。サーバーにはそのハッシュ値だけが届く
- Worker（`server/index.js`）はページの配信、相手探し（`/signal/{room}`）、TURN 認証情報の発行（`/turn`）を担う

Demo: https://live-translate.fogtype.workers.dev

## 設定

| 名前                 | 種類     | 内容                                                                     |
| -------------------- | -------- | ------------------------------------------------------------------------ |
| `TURN_KEY_ID`        | secret   | Cloudflare Realtime の TURN キー ID。なければ STUN のみ                  |
| `TURN_KEY_API_TOKEN` | secret   | TURN キーの API トークン                                                 |
| `ALLOWED_ORIGINS`    | variable | Worker 以外でページを配信する元（カンマ区切り）。例: GitHub Pages の URL |

GitHub Pages などで配信する場合は、`index.html` の `<meta name="collab-server">` に Worker の URL を書く。

## 開発

```sh
npm install
npm run vendor
npm run dev
```

## ライセンス

AGPL-3.0-or-later
