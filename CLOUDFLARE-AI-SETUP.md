# 都道府県バトル：Cloudflare無料AI接続

このリポジトリには、Cloudflare Workers AIをゲームのAI会話・指示解析・都道府県AIターン判断に接続するWorkerを置いています。

## 構成
- Worker名: \`todouhukenbattle-ai\`
- AIモデル: \`@cf/zai-org/glm-4.7-flash\`
- AI binding: \`AI\`
- API: \`POST /v1/chat/completions\`
- 確認用: \`GET /health\`
- レート制限: 1つのIPにつき概ね24リクエスト/60秒（Cloudflareのローカル・近似制限）

APIキーをブラウザに保存せず、WorkerのAI bindingからモデルを呼び出します。
GitHub Pagesのオリジン \`https://cosmosapr3-code.github.io\` だけをCORSで許可します。CORSは認証ではないため、Worker側のレート制限も併用しています。

## 無料枠について
Cloudflare Workers AIには無料枠がありますが、無制限ではありません。無料枠の上限に達すると追加の推論は失敗します。ゲームの47県AIを毎ターン何度も個別呼び出しすると枠を消費するので、ターン判断は一括処理する設計を推奨します。

## デプロイ
Cloudflare Workerとして \`cloudflare-worker.js\` を公開し、\`wrangler.toml\` と同じ設定を適用してください。
必要な必須設定は1つです。
1. Workers AI binding: 変数名 \`AI\`
2. Rate Limiting binding: 変数名 \`AI_LIMITER\`、namespace ID \`7261202\`、24 requests / 60 seconds

公開後、WorkerのURLの末尾に \`/v1\` を付けたURLをゲームの「設定 / AI接続」に入力します。例: \`https://todouhukenbattle-ai.<workers.devのサブドメイン>.workers.dev/v1\`

このリポジトリへのコミットだけではCloudflareへのデプロイは完了しません。実際のWorker公開はCloudflareアカウント側で行う必要があります。
