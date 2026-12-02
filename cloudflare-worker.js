const MODEL = "@cf/zai-org/glm-4.7-flash";
const ALLOWED_ORIGIN = "https://cosmosapr3-code.github.io";
const ALLOWED_ORIGINS = new Set([ALLOWED_ORIGIN, "null"]);
function corsOrigin(origin) { return ALLOWED_ORIGINS.has(origin) ? origin : ""; }
const MAX_BODY = 48 * 1024;
const MAX_MESSAGES = 16;
const MAX_TOTAL_TEXT = 30000;

function json(data, status, origin) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
  const allowedOrigin = corsOrigin(origin);
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return new Response(JSON.stringify(data), { status: status || 200, headers });
}

function fail(message, status, origin) {
  return json({ error: { message: message, type: "worker_error" } }, status || 400, origin);
}

function contentText(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const value =
    result.response ??
    result.output_text ??
    result.generated_text ??
    result.content ??
    result.choices?.[0]?.message?.content;
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return JSON.stringify(value);
  return "";
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      if (!ALLOWED_ORIGINS.has(origin)) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
          "Vary": "Origin"
        }
      });
    }

    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return fail("このサイトからの接続は許可されていません。", 403, "");
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        service: "todouhukenbattle-ai",
        provider: "Cloudflare Workers AI",
        model: MODEL
      }, 200, origin);
    }

    if (!ALLOWED_ORIGINS.has(origin)) {
      return fail("AIリクエストは許可されたゲームページから送信してください。", 403, "");
    }

    if (request.method !== "POST" ||
        (url.pathname !== "/v1/chat/completions" && url.pathname !== "/chat/completions")) {
      return fail("このAPIパスには対応していません。", 404, origin);
    }

    if (!env.AI || typeof env.AI.run !== "function") {
      return fail("Cloudflare Workers AI binding（AI）が設定されていません。", 503, origin);
    }

    const declaredLength = Number(request.headers.get("Content-Length") || 0);
    if (declaredLength > MAX_BODY) return fail("リクエストが大きすぎます。", 413, origin);

    let body;
    try {
      const raw = await request.text();
      if (raw.length > MAX_BODY) return fail("リクエストが大きすぎます。", 413, origin);
      body = JSON.parse(raw);
    } catch (_) {
      return fail("JSON形式のリクエストを送ってください。", 400, origin);
    }

    if (!Array.isArray(body.messages) || body.messages.length < 1 ||
        body.messages.length > MAX_MESSAGES) {
      return fail("messagesの数が不正です。", 400, origin);
    }

    const messages = [];
    let totalText = 0;
    for (const message of body.messages) {
      if (!message || !["system", "user", "assistant"].includes(message.role) ||
          typeof message.content !== "string") {
        return fail("メッセージ形式が不正です。", 400, origin);
      }
      const content = message.content.slice(0, 12000);
      totalText += content.length;
      messages.push({ role: message.role, content: content });
    }
    if (totalText > MAX_TOTAL_TEXT) {
      return fail("会話履歴が長すぎます。", 413, origin);
    }

    if (env.AI_LIMITER && typeof env.AI_LIMITER.limit === "function") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const limit = await env.AI_LIMITER.limit({ key: ip });
      if (!limit.success) return fail("利用回数が多すぎます。少し時間をおいてください。", 429, origin);
    }

    const maxTokens = Math.max(64, Math.min(Number(body.max_tokens || body.max_completion_tokens || 700), 1800));
    const temperature = Math.max(0, Math.min(Number(body.temperature ?? 0.4), 1.2));

    try {
      const result = await env.AI.run(MODEL, {
        messages: messages,
        max_tokens: maxTokens,
        temperature: temperature,
        response_format: body.response_format || { type: "json_object" }
      });
      const answer = contentText(result);
      if (!answer) return fail("AIから空の返答が届きました。", 502, origin);

      return json({
        id: "cf-" + Date.now(),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: MODEL,
        choices: [{
          index: 0,
          message: { role: "assistant", content: answer },
          finish_reason: "stop"
        }]
      }, 200, origin);
    } catch (error) {
      const message = String(error && error.message || error || "unknown error");
      const status = /limit|quota|neuron/i.test(message) ? 429 : 502;
      return fail(
        status === 429
          ? "Workers AIの本日の無料利用枠に達した可能性があります。翌日のリセット後に再試行してください。"
          : "Workers AIの処理に失敗しました。モデルの混雑または設定を確認してください。",
        status,
        origin
      );
    }
  }
};