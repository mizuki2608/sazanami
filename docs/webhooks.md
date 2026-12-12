# Discord Webhook 通知（ノート公開・公開ノート更新）

最終更新: 2026-12-10

ノートを公開した時・公開ノートを更新した時に、Discord の Webhook へ1通の通知を送る。
実装は `src/lib/server/notify-webhook.ts` に集約している。

## 環境変数

| 変数                  | 必須 | 説明                                                                      |
| --------------------- | ---- | ------------------------------------------------------------------------- |
| `DISCORD_WEBHOOK_URL` | 任意 | Discord Webhook の URL（`https://discord.com/api/webhooks/<id>/<token>`） |

- **未設定なら完全な no-op**（fetch も例外もしない）。ノート保存の挙動は一切変わらない。
- 本番/dev の Worker では secret として設定する:
  ```bash
  bunx wrangler secret put DISCORD_WEBHOOK_URL --env dev
  bunx wrangler secret put DISCORD_WEBHOOK_URL   # 本番
  ```
- ローカルは `.env` に書く（`.env.example` にキーのみ記載）。

解決順は `platform.env.DISCORD_WEBHOOK_URL`（Workers）→ `$env/dynamic/private`（ローカル `.env`）。

## 発火条件

**「公開ページに実際に出る状態」= `is_public = true` かつ `status = 'box'`** を基準に判定する（`isPubliclyVisible` / `resolveNotificationKind`）。公開ページ `/p/[id]` が `is_public && status='box'` でしか引けないため、box 以外を公開にしても通知しない（404リンクを送らない）。

| 保存前（可視） | 保存後（可視） | 送る内容 |
| -------------- | -------------- | -------- |
| no             | yes            | 「公開」 |
| yes            | yes（更新）    | 「更新」 |
| yes            | no             | 送らない |
| no             | no             | 送らない |

- 変更が無かった保存（PUT の早期リターン等）では送らない。
- 対象ルート:
  - `POST /api/notes`（通常は `isPublic=false` で作られるため発火しない）
  - `PUT /api/notes/[id]`
  - `POST /api/v1/notes`（`isPublic: true` + `status: 'box'` で作成した時に「公開」）
  - `PUT /api/v1/notes/[id]`
  - `POST /api/notes/[id]/status`（公開ノートが inbox 等から box に入った時に「公開」）
  - `POST /home/note/new?/default`（JS無効時のフォームフォールバック）

## 送信のタイミング（2026-12-13変更）

通知は**その場では送らない**。`note_notification_queue` に積み、**2時間おきのまとめ配信**で1通に畳む。

- まとめ配信: `POST /api/notify/digest`（`Authorization: Bearer NOTIFY_DIGEST_TOKEN`）
- cron: Hermes の `sazanami-notify-digest`（`~/.hermes/scripts/sazanami_digest.sh`・2時間ごと）
- 同じノートの複数更新は1件に集約（公開が含まれていれば「公開」扱い）。表示は最大10件
- 配信時に `is_public && status='box'` でなくなったものは捨てる（404リンクを送らない）
- URL未設定ならキューにも積まない

## ペイロード

Discord Webhook の JSON。`embeds` 1件。

```json
{
	"embeds": [
		{
			"title": "ノートのタイトル",
			"url": "https://sazanami.kaedesato.work/p/01JXXXXXXXXXXXXXXXXXXXXXXX",
			"description": "本文をプレーンテキスト化した先頭200字",
			"color": 8512974,
			"footer": { "text": "公開" }
		}
	]
}
```

- `url`: 既存の公開ページと同じ `"/p/" + note.id`（`src/routes/p/[id]/+page.server.ts` が `params.id` を `notes.id` と照合している。slug は使わない）。origin は保存リクエストのURLから取る。
- `description`: `src/lib/utils/ogp.ts` の `markdownToPlainText()`（見出し記号・強調・リンク・画像・コードブロックを落とし空白を畳む）で変換し、先頭200字。空なら「（本文なし）」。
- `footer.text`: `公開` / `更新`。
- `title`: 空なら「（無題）」、Discord の上限に合わせて256字で切る。

## 送出の仕方（レスポンスを遅らせない）

- Cloudflare Workers: `platform.context.waitUntil`（無ければ `platform.ctx.waitUntil`）に載せる。
- waitUntil が無い環境（ローカル `bun run dev`）: await しない。fetch 自体に **3秒のタイムアウト**（`AbortSignal.timeout`）を付けている。
- 失敗（非2xx・ネットワークエラー・タイムアウト）は `console.error` のみ。**ノート保存を失敗させない**。

## SSRF 対策

送信先は `isAllowedWebhookUrl()` で検証する。

- `https:` のみ
- ホストは `discord.com` / `discordapp.com` / `ptb.discord.com` / `canary.discord.com` の完全一致のみ
- それ以外は送らず `console.error`（設定ミスを静かに握りつぶさない）

## テスト

- `tests/unit/notify-webhook.test.ts`: `buildDiscordPayload` のペイロード、URL検証、発火条件、未設定時に fetch しないこと
- `tests/integration/note-webhook.test.ts`: 公開時に送る / 非公開のまま送らない / 更新時に送る / 非公開化では送らない / 内部API PUT / URL未設定（fetch モックで検証）
