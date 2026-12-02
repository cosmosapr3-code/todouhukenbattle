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
GitHub Pagesのオリジン \`https://cosmosapr3-code.github.io\` と、ローカルHTMLを開いた際のOrigin \`null\` を許可します。ほかの公開ドメインでゲームを配信する場合は、Workerコードの許可オリジンをそのドメインに合わせてください。CORSは認証ではないため、Worker URLを広く公開する場合は利用制限も検討してください。

## 無料枠について
Cloudflare Workers AIには無料枠がありますが、無制限ではありません。無料枠の上限に達すると追加の推論は失敗します。ゲームの47県AIを毎ターン何度も個別呼び出しすると枠を消費するので、ターン判断は一括処理する設計を推奨します。

## デプロイ
Cloudflare Workerとして \`cloudflare-worker.js\` を公開し、\`wrangler.toml\` と同じ設定を適用してください。
必要な必須設定は1つです。
1. Workers AI binding: 変数名 \`AI\`

\`AI_LIMITER\` は任意です。設定していない場合、Worker内の追加レート制限は動作しません。

公開後、WorkerのURLの末尾に \`/v1\` を付けたURLをゲームの「設定 / AI接続」に入力します。例: \`https://todouhukenbattle-ai.<workers.devのサブドメイン>.workers.dev/v1\`

Workerコードを変更した場合は、CloudflareダッシュボードのWorkerエディターにも最新版を反映してDeployしてください。GitHubへのコミットだけでは、すでに公開済みWorkerのコードは自動更新されません。
