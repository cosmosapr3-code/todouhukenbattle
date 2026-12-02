/*
 * 都道府県バトルロワイヤル - Cloudflare Workers AI 中継 Worker
 *
 * 必須設定:
 *   Workers AI binding の Variable name を AI にする
 *
 * 公開URL:
 *   GET  /          Worker状態
 *   GET  /health    AI binding状態
 *   GET  /v1        API情報
 *   POST /v1/chat/completions
 *
 * ゲーム側の設定:
 *   https://todouhukenbattle-ai.<your-subdomain>.workers.dev/v1
 *
 * APIキーは不要。AIモデルはCloudflare Workers AI側で実行する。
 */

const SERVICE_NAME = "todouhukenbattle-ai";
const MODEL = "@cf/zai-org/glm-4.7-flash";
const WORKER_BUILD = "2026-12-02-thinking-disabled";

/*
 * ゲームを公開している場所のOrigin。
 * GitHub PagesのURLが変わった場合は、ここに正確なOriginを追加する。
 * file:// から直接HTMLを開いた場合のOrigin nullも許可する。
 */
const ALLOWED_ORIGINS = new Set([
  "https://cosmosapr3-code.github.io",
  "null"
]);

const MAX_BODY_BYTES = 128 * 1024;
const MAX_MESSAGES = 18;
const MAX_MESSAGE_CHARS = 50000;
const MAX_TOTAL_CHARS = 100000;
const MAX_OUTPUT_TOKENS = 5000;

/*
 * 簡易レート制限。
 * Workerインスタンスごとの制限なので、厳密な全世界共通制限ではない。
 * AI_LIMITER bindingが追加されている場合は、そちらの制限も適用する。
 */
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_BUCKETS = new Map();

function normalizeOrigin(origin) {
  const value = String(origin || "").trim();
  if (value === "null") return "null";
  if (!value) return "";
  try {
    return new URL(value).origin;
  } catch (error) {
    return value.replace(/\/+$/, "");
  }
}

function isAllowedOrigin(origin) {
  const value=normalizeOrigin(origin);
  if(!value)return false;
  if(value==="null")return true;
  try{
    const parsed=new URL(value);
    // GitHub Pagesだけに固定せず、HTTPSの公開ゲームOriginを許可する。
    return parsed.protocol==="https:" || parsed.protocol==="http:";
  }catch(error){return false;}
}

function corsHeaders(origin) {
  const headers = {
    "Vary": "Origin",
    "Cache-Control": "no-store"
  };

  if (isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }

  return headers;
}

function jsonResponse(data, status, origin, extraHeaders) {
  const headers = new Headers(corsHeaders(origin));
  headers.set("Content-Type", "application/json; charset=utf-8");

  if (extraHeaders && typeof extraHeaders === "object") {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, String(value));
    }
  }

  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: headers
  });
}

function errorResponse(message, status, origin, detail) {
  const error = {
    error: {
      message: String(message || "処理に失敗しました。"),
      type: "worker_error"
    }
  };

  if (detail) {
    error.error.detail = String(detail).slice(0, 400);
  }

  return jsonResponse(error, status || 400, origin);
}

function getRateLimitKey(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

function checkLocalRateLimit(request) {
  const now = Date.now();
  const key = getRateLimitKey(request);
  let bucket = RATE_BUCKETS.get(key);

  if (!bucket || now >= bucket.resetAt) {
    bucket = {
      count: 0,
      resetAt: now + RATE_WINDOW_MS
    };
  }

  bucket.count += 1;
  RATE_BUCKETS.set(key, bucket);

  if (RATE_BUCKETS.size > 3000) {
    for (const [oldKey, oldBucket] of RATE_BUCKETS.entries()) {
      if (now >= oldBucket.resetAt) {
        RATE_BUCKETS.delete(oldKey);
      }
    }
  }

  return {
    allowed: bucket.count <= RATE_LIMIT,
    retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
  };
}

async function checkOptionalCloudflareRateLimit(request, env) {
  if (!env.AI_LIMITER || typeof env.AI_LIMITER.limit !== "function") {
    return { allowed: true };
  }

  try {
    const result = await env.AI_LIMITER.limit({
      key: getRateLimitKey(request)
    });

    return {
      allowed: !!result.success
    };
  } catch (error) {
    /*
     * AI_LIMITERを設定していない場合や、一時的に失敗した場合は
     * 内蔵の簡易レート制限を継続する。
     */
    return { allowed: true };
  }
}

function extractText(result, depth) {
  depth=depth||0;
  if(depth>6||result==null)return "";
  if(typeof result==="string")return result.trim();
  if(Array.isArray(result))return result.map(x=>extractText(x,depth+1)).filter(Boolean).join("\\n");
  if(typeof result!=="object")return "";
  for(const key of ["response","output_text","generated_text","text","content"]){
    if(result[key]!=null){const value=extractText(result[key],depth+1);if(value)return value;}
  }
  if(Array.isArray(result.choices)){
    for(const choice of result.choices){
      const message=choice&&(choice.message||choice.delta);
      if(message){const value=extractText(message.content,depth+1);if(value)return value;}
      const choiceText=extractText(choice&&choice.text,depth+1);if(choiceText)return choiceText;
    }
  }
  for(const key of ["result","output","data","message"]){
    if(result[key]!=null){const value=extractText(result[key],depth+1);if(value)return value;}
  }
  return "";
}
function describeAIResult(result){
  if(result==null)return "返却値がnullです。";
  if(typeof result!=="object")return "返却値の型: "+typeof result;
  const keys=Object.keys(result).slice(0,20);
  const choice=Array.isArray(result.choices)?result.choices[0]:null;
  const message=choice&&choice.message;
  return "返却値のキー: "+keys.join(", ")+
    (choice?" / choices[0]: "+Object.keys(choice).join(", "):"")+
    (message?" / message: "+Object.keys(message).join(", "):"");
}

function normalizeMessages(input) {
  if (!Array.isArray(input)) {
    throw new Error("messagesは配列で指定してください。");
  }

  if (input.length < 1 || input.length > MAX_MESSAGES) {
    throw new Error("messagesの件数は1〜" + MAX_MESSAGES + "件にしてください。");
  }

  const allowedRoles = new Set(["system", "user", "assistant"]);
  const messages = [];
  let totalChars = 0;

  for (const item of input) {
    if (!item || typeof item !== "object") {
      throw new Error("メッセージ形式が正しくありません。");
    }

    if (!allowedRoles.has(item.role)) {
      throw new Error("使用できないメッセージroleです。");
    }

    if (typeof item.content !== "string") {
      throw new Error("メッセージcontentは文字列で指定してください。");
    }

    const content = item.content.slice(0, MAX_MESSAGE_CHARS);
    totalChars += content.length;

    messages.push({
      role: item.role,
      content: content
    });
  }

  if (totalChars > MAX_TOTAL_CHARS) {
    throw new Error("会話履歴が長すぎます。少し短くしてください。");
  }

  return messages;
}

function normalizeResponseFormat(value) {
  if (!value || typeof value !== "object") {
    return { type: "json_object" };
  }

  if (value.type === "json_object") {
    return { type: "json_object" };
  }

  if (value.type === "json_schema" && value.json_schema) {
    return value;
  }

  /*
   * このゲームはJSON形式の返答を利用するため、
   * 不明な指定は安全側でJSONモードにする。
   */
  return { type: "json_object" };
}

function completionResponse(text, requestedModel) {
  return {
    id: "cf-worker-" + Date.now(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: requestedModel || MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text
        },
        finish_reason: "stop"
      }
    ]
  };
}

function getServiceInfo(env) {
  const hasAI = !!(env && env.AI && typeof env.AI.run === "function");

  return {
    ok: true,
    service: SERVICE_NAME,
    version: "2026-12-02-origin-fix",
    allowedOrigins: Array.from(ALLOWED_ORIGINS),
    provider: "Cloudflare Workers AI",
    model: MODEL,
    aiBindingConfigured: hasAI,
    endpoints: {
      health: "GET /health",
      chat: "POST /v1/chat/completions"
    },
    note: hasAI
      ? "WorkerとWorkers AI Bindingを確認しました。"
      : "Workerは起動していますが、Workers AI Binding「AI」が未設定です。"
  };
}

async function handleChatCompletion(request, env, origin) {
  if (!isAllowedOrigin(origin)) {
    return errorResponse(
      "許可されたゲームページからアクセスしてください。",
      403,
      origin,
      "受信Origin: " + (origin || "(なし)") + " / 許可Origin: " + Array.from(ALLOWED_ORIGINS).join(", ")
    );
  }

  if (!env.AI || typeof env.AI.run !== "function") {
    return errorResponse(
      "Workers AI Bindingが設定されていません。CloudflareのWorker Settings > Bindingsで、Workers AIの変数名をAIにしてください。",
      503,
      origin
    );
  }

  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return errorResponse("リクエストが大きすぎます。", 413, origin);
  }

  let rawBody = "";
  let body;

  try {
    rawBody = await request.text();

    if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
      return errorResponse("リクエストが大きすぎます。", 413, origin);
    }

    body = JSON.parse(rawBody);
  } catch (error) {
    return errorResponse(
      "JSON形式のリクエストを送ってください。",
      400,
      origin,
      error && error.message
    );
  }

  let messages;

  try {
    messages = normalizeMessages(body.messages);
  } catch (error) {
    return errorResponse(error.message, 400, origin);
  }

  const localLimit = checkLocalRateLimit(request);

  if (!localLimit.allowed) {
    return errorResponse(
      "短時間の利用回数が多すぎます。少し待ってから再試行してください。",
      429,
      origin,
      "retry-after: " + localLimit.retryAfter + " seconds"
    );
  }

  const cloudflareLimit = await checkOptionalCloudflareRateLimit(request, env);

  if (!cloudflareLimit.allowed) {
    return errorResponse(
      "利用回数制限に達しました。少し待ってから再試行してください。",
      429,
      origin
    );
  }

  const rawMaxTokens =
    body.max_completion_tokens != null
      ? Number(body.max_completion_tokens)
      : Number(body.max_tokens != null ? body.max_tokens : 700);

  const maxTokens = Number.isFinite(rawMaxTokens)
    ? Math.max(256, Math.min(Math.floor(rawMaxTokens), MAX_OUTPUT_TOKENS))
    : 700;

  const rawTemperature = Number(
    body.temperature != null ? body.temperature : 0.4
  );

  const temperature = Number.isFinite(rawTemperature)
    ? Math.max(0, Math.min(rawTemperature, 2))
    : 0.4;

  const responseFormat = normalizeResponseFormat(body.response_format);

  try {
    const result = await env.AI.run(MODEL, {
      messages: messages,
      max_tokens: maxTokens,
      temperature: temperature,
      response_format: responseFormat,
      // GLM-4.7-Flashはthinkingが既定で有効。ゲーム対話では最終回答を優先する。
      reasoning_effort: null,
      chat_template_kwargs: { enable_thinking: false },
      stream: false
    });

    const answer = extractText(result);

    if (!answer || !answer.trim()) {
      return errorResponse(
        "Workers AIから最終回答テキストを取得できませんでした。",
        502,
        origin,
        describeAIResult(result)
      );
    }

    return jsonResponse(
      completionResponse(answer.trim(), MODEL),
      200,
      origin
    );
  } catch (error) {
    const detail = String(
      error && error.message ? error.message : error || "unknown error"
    );

    const lower = detail.toLowerCase();
    let status = 502;
    let message = "Workers AIの処理に失敗しました。WorkerのAI Bindingとモデルの利用状態を確認してください。";

    if (
      lower.includes("quota") ||
      lower.includes("neuron") ||
      lower.includes("rate limit") ||
      lower.includes("too many")
    ) {
      status = 429;
      message = "Workers AIの無料利用枠または利用回数の上限に達した可能性があります。時間をおいて再試行してください。";
    } else if (
      lower.includes("binding") ||
      lower.includes("not configured") ||
      lower.includes("not found")
    ) {
      status = 503;
      message = "Workers AI Binding「AI」が見つかりません。CloudflareのWorker設定を確認してください。";
    } else if (
      lower.includes("model") ||
      lower.includes("permission") ||
      lower.includes("unauthorized") ||
      lower.includes("forbidden")
    ) {
      status = 503;
      message = "指定モデルを実行できません。モデル名とCloudflareアカウントの利用条件を確認してください。";
    }

    return errorResponse(message, status, origin, detail);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const origin = request.headers.get("Origin") || "";

    /*
     * 外部サイトからの不正なブラウザアクセスを拒否。
     * Originがない通常のブラウザ直接GETは、状態確認のため許可する。
     */
    if (origin && !isAllowedOrigin(origin)) {
      return errorResponse(
        "このサイトからの接続は許可されていません。",
        403,
        "",
        "受信Origin: " + origin + " / 許可Origin: " + Array.from(ALLOWED_ORIGINS).join(", ")
      );
    }

    if (request.method === "OPTIONS") {
      if (!isAllowedOrigin(origin)) {
        return new Response(null, { status: 403 });
      }

      const headers = new Headers(corsHeaders(origin));
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      headers.set("Access-Control-Allow-Headers", "Content-Type");
      headers.set("Access-Control-Max-Age", "86400");

      return new Response(null, {
        status: 204,
        headers: headers
      });
    }

    /*
     * URLを直接開いたときは、エラーではなく状態情報を表示する。
     */
    if (
      request.method === "GET" &&
      (pathname === "/" || pathname === "/health" || pathname === "/v1")
    ) {
      return jsonResponse(getServiceInfo(env), 200, origin);
    }

    /*
     * APIのURLをブラウザで直接開いた場合は、
     * POSTでゲームから呼び出すAPIであることを案内する。
     */
    if (
      request.method === "GET" &&
      (pathname === "/chat/completions" ||
       pathname === "/v1/chat/completions")
    ) {
      return jsonResponse(
        {
          ok: true,
          service: SERVICE_NAME,
          endpoint: "POST /v1/chat/completions",
          model: MODEL,
          note: "このURLはゲームからPOSTで呼び出すAI APIです。ブラウザで直接開く画面ではありません。"
        },
        200,
        origin
      );
    }

    if (request.method !== "POST") {
      return errorResponse(
        "このURLではGET（状態確認）またはPOST（AI呼び出し）を使用してください。",
        405,
        origin,
        "method: " + request.method
      );
    }

    if (
      pathname !== "/v1/chat/completions" &&
      pathname !== "/chat/completions"
    ) {
      return errorResponse(
        "APIパスが正しくありません。/v1/chat/completions を使用してください。",
        404,
        origin
      );
    }

    return handleChatCompletion(request, env, origin);
  }
};