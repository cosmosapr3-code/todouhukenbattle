/*
 * 都道府県バトルロワイヤル
 * Cloudflare Workers AI 中継 Worker - 全置換版
 *
 * Cloudflare側の必須設定:
 *   Workers AI binding を追加
 *   Variable name: AI
 *
 * ゲーム側の接続先:
 *   https://todouhukenbattle-ai.little-leaf-45b9.workers.dev/v1
 *
 * ゲームは上記URLに /chat/completions を付けてPOSTします。
 * このWorkerは /v1/chat/completions と /chat/completions の両方に対応します。
 *
 * 重要:
 *   - Gemma 4 26B A4BをWorkers AI bindingから直接実行します。
 *   - JSON modeは強制しません。ゲーム側のsystem promptに従ってJSON本文を生成します。
 *   - 外部AIが失敗した場合、定型文に偽装せずHTTPエラーを返します。
 */

const SERVICE_NAME = "todouhukenbattle-ai";
const BUILD_VERSION = "2026-12-02-gemma-queued-retry-4";
const MODEL = "@cf/google/gemma-4-26b-a4b-it";

const MAX_BODY_BYTES = 160 * 1024;
const MAX_MESSAGES = 24;
const MAX_MESSAGE_CHARS = 50000;
const MAX_TOTAL_CHARS = 120000;
const MAX_OUTPUT_TOKENS = 1200;
const AI_GENERATION_TIMEOUT_MS = 24000;

const RATE_LIMIT_PER_MINUTE = 30;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_BUCKETS = new Map();

/* ---------- 共通レスポンス ---------- */

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Access-Control-Expose-Headers": "Retry-After, X-Worker-Version, X-AI-Model",
    "Cache-Control": "no-store"
  };
}

function jsonResponse(data, status) {
  const headers = new Headers(corsHeaders());
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("X-Worker-Version", BUILD_VERSION);
  headers.set("X-AI-Model", MODEL);

  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers
  });
}

function errorResponse(message, status, detail) {
  const error = {
    message: String(message || "処理に失敗しました。"),
    type: "worker_error"
  };

  if (detail) {
    error.detail = String(detail).slice(0, 1000);
  }

  const response = jsonResponse({ error: error }, status || 500);
  const retryAfter = String(detail || "").match(/retry-after:\s*(\d+)/i);
  if (Number(status) === 429 && retryAfter) {
    response.headers.set("Retry-After", retryAfter[1]);
  }
  return response;
}

function getErrorMessage(error) {
  if (error && typeof error.message === "string") return error.message;
  return String(error || "unknown error");
}

/* ---------- AI Binding ---------- */

function hasAI(env) {
  return !!(env && env.AI && typeof env.AI.run === "function");
}

/*
 * Workers AIの返却形式がモデルやランタイムで多少異なっても
 * 文章部分を取り出せるようにする。
 */
function extractAIText(value, depth) {
  const level = depth || 0;
  if (level > 8 || value == null) return "";

  if (typeof value === "string") return value.trim();

  if (Array.isArray(value)) {
    return value
      .map(function (item) {
        return extractAIText(item, level + 1);
      })
      .filter(Boolean)
      .join("\n");
  }

  if (typeof value !== "object") return "";

  const preferredKeys = [
    "response",
    "output_text",
    "generated_text",
    "text",
    "content"
  ];

  for (const key of preferredKeys) {
    if (value[key] !== undefined && value[key] !== null) {
      const found = extractAIText(value[key], level + 1);
      if (found) return found;
    }
  }

  if (Array.isArray(value.choices)) {
    for (const choice of value.choices) {
      if (!choice || typeof choice !== "object") continue;

      const message = choice.message || choice.delta;
      if (message) {
        const found = extractAIText(message.content, level + 1);
        if (found) return found;
      }

      const choiceText = extractAIText(choice.text, level + 1);
      if (choiceText) return choiceText;
    }
  }

  for (const key of ["result", "output", "data", "message"]) {
    if (value[key] !== undefined && value[key] !== null) {
      const found = extractAIText(value[key], level + 1);
      if (found) return found;
    }
  }

  return "";
}

function describeAIResult(value) {
  if (value == null) return "Workers AIの返却値がnullです。";
  if (typeof value !== "object") {
    return "Workers AIの返却型: " + typeof value;
  }

  const keys = Object.keys(value).slice(0, 30);
  return "Workers AIの返却キー: " + keys.join(", ");
}

/* ---------- リクエスト検証 ---------- */

async function readJsonBody(request) {
  const declaredLength = Number(request.headers.get("Content-Length") || 0);

  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new Error("リクエスト本文が大きすぎます。");
  }

  const raw = await request.text();
  const byteLength = new TextEncoder().encode(raw).byteLength;

  if (byteLength > MAX_BODY_BYTES) {
    throw new Error("リクエスト本文が大きすぎます。");
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error("JSON形式が正しくありません。");
  }
}

function normalizeMessages(input) {
  if (!Array.isArray(input)) {
    throw new Error("messagesは配列で指定してください。");
  }

  if (input.length < 1 || input.length > MAX_MESSAGES) {
    throw new Error("messagesは1〜" + MAX_MESSAGES + "件で指定してください。");
  }

  const allowedRoles = new Set(["system", "user", "assistant"]);
  const output = [];
  let totalLength = 0;

  for (let i = 0; i < input.length; i++) {
    const item = input[i];

    if (!item || typeof item !== "object") {
      throw new Error("messages[" + i + "]の形式が正しくありません。");
    }

    if (!allowedRoles.has(item.role)) {
      throw new Error("messages[" + i + "]のroleが正しくありません。");
    }

    if (typeof item.content !== "string" || !item.content.trim()) {
      throw new Error("messages[" + i + "]のcontentが空です。");
    }

    if (item.content.length > MAX_MESSAGE_CHARS) {
      throw new Error("1件のメッセージが長すぎます。");
    }

    totalLength += item.content.length;
    output.push({
      role: item.role,
      content: item.content
    });
  }

  if (totalLength > MAX_TOTAL_CHARS) {
    throw new Error("会話履歴が長すぎます。");
  }

  return output;
}

/* ---------- 簡易レート制限 ---------- */

/*
 * このMapによる制限はWorkerインスタンス単位です。
 * 全インスタンス共通の上限が必要な場合はCloudflare Rate Limiting bindingも追加してください。
 */
function checkLocalRateLimit(request) {
  const now = Date.now();
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  let bucket = RATE_BUCKETS.get(ip);

  if (!bucket || now >= bucket.resetAt) {
    bucket = {
      count: 0,
      resetAt: now + RATE_WINDOW_MS
    };
  }

  bucket.count += 1;
  RATE_BUCKETS.set(ip, bucket);

  if (RATE_BUCKETS.size > 3000) {
    for (const entry of RATE_BUCKETS.entries()) {
      if (now >= entry[1].resetAt) RATE_BUCKETS.delete(entry[0]);
    }
  }

  return {
    allowed: bucket.count <= RATE_LIMIT_PER_MINUTE,
    remaining: Math.max(0, RATE_LIMIT_PER_MINUTE - bucket.count),
    retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
  };
}

async function checkOptionalRateLimit(request, env) {
  if (!env || !env.AI_LIMITER || typeof env.AI_LIMITER.limit !== "function") {
    return { allowed: true };
  }

  try {
    const result = await env.AI_LIMITER.limit({
      key: request.headers.get("CF-Connecting-IP") || "unknown"
    });
    return { allowed: !!result.success };
  } catch (error) {
    // 任意のAI_LIMITER bindingが一時的に失敗しても内蔵制限で継続する。
    return { allowed: true };
  }
}

/* ---------- OpenAI互換レスポンス ---------- */

function makeCompletion(answer) {
  return {
    id: "chatcmpl-" + Date.now().toString(36),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: answer
        },
        finish_reason: "stop"
      }
    ]
  };
}

/* ---------- Workers AI 実行 ---------- */

async function runAI(messages, maxTokens, temperature, env) {
  if (!hasAI(env)) {
    const error = new Error(
      "CloudflareのWorkers AI Binding「AI」がありません。WorkerのSettings > BindingsでWorkers AIを追加し、変数名をAIにしてください。"
    );
    error.status = 503;
    throw error;
  }

  /*
   * JSON modeはここでは渡さない。
   * ゲーム側はsystem promptでJSONのみを返すよう指示している。
   * Gemma 4 26B A4Bではthinkingを明示的に無効化し、最終回答の生成に集中させる。
   */
  const input = {
    messages: messages,
    max_completion_tokens: maxTokens,
    temperature: temperature,
    chat_template_kwargs: {
      enable_thinking: false
    },
    stream: false
  };

  let result;

  let timeoutId;
  try {
    const timeout = new Promise(function (_, reject) {
      timeoutId = setTimeout(function () {
        const error = new Error("Workers AIの生成が24秒以内に完了しませんでした。");
        error.status = 504;
        reject(error);
      }, AI_GENERATION_TIMEOUT_MS);
    });
    const inference = (async function () {
      // rejectIfBusyは容量不足時に即429を返すため使わず、Cloudflare側の容量待ちキューを利用する。
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await env.AI.run(MODEL, input);
        } catch (error) {
          const detail = getErrorMessage(error).toLowerCase();
          const busy =
            detail.includes("capacity") ||
            detail.includes("3040") ||
            detail.includes("temporarily exceeded") ||
            detail.includes("busy") ||
            detail.includes("429");
          if (attempt < 2 && busy) {
            await new Promise(resolve => setTimeout(resolve, 650 * (attempt + 1)));
            continue;
          }
          throw error;
        }
      }
      throw new Error("Workers AI capacity retry exhausted.");
    })();
    result = await Promise.race([inference, timeout]);
  } catch (error) {
    const message = getErrorMessage(error);
    const lower = message.toLowerCase();

    const wrapped = new Error(message);
    if (Number(error && error.status) === 504) {
      wrapped.status = 504;
    } else if (
      lower.includes("quota") ||
      lower.includes("daily free allocation") ||
      lower.includes("3036") ||
      lower.includes("rate limit") ||
      lower.includes("too many") ||
      lower.includes("exceeded") ||
      lower.includes("capacity") ||
      lower.includes("busy") ||
      lower.includes("3040") ||
      lower.includes("429")
    ) {
      wrapped.status = 429;
    } else if (
      lower.includes("binding") ||
      lower.includes("not configured") ||
      lower.includes("not found")
    ) {
      wrapped.status = 503;
    } else {
      wrapped.status = 502;
    }
    throw wrapped;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }

  const answer = extractAIText(result);

  if (!answer) {
    const error = new Error(
      "Workers AIは応答しましたが、返答本文が空でした。"
    );
    error.status = 502;
    error.detail = describeAIResult(result);
    throw error;
  }

  return answer;
}

/* ---------- チャットAPI ---------- */

async function handleChat(request, env) {
  let body;

  try {
    body = await readJsonBody(request);
  } catch (error) {
    return errorResponse(error.message, 400);
  }

  if (body.stream === true) {
    return errorResponse(
      "stream:trueには対応していません。stream:falseで送信してください。",
      400
    );
  }

  let messages;

  try {
    messages = normalizeMessages(body.messages);
  } catch (error) {
    return errorResponse(error.message, 400);
  }

  const localLimit = checkLocalRateLimit(request);

  if (!localLimit.allowed) {
    return errorResponse(
      "短時間のAI利用回数が上限に達しました。少し待ってから再試行してください。",
      429,
      "retry-after: " + localLimit.retryAfter + " seconds"
    );
  }

  const cloudflareLimit = await checkOptionalRateLimit(request, env);

  if (!cloudflareLimit.allowed) {
    return errorResponse(
      "Cloudflareの利用回数制限に達しました。少し待ってから再試行してください。",
      429
    );
  }

  const requestedTokens =
    body.max_completion_tokens != null
      ? Number(body.max_completion_tokens)
      : Number(body.max_tokens != null ? body.max_tokens : 900);

  const maxTokens = Number.isFinite(requestedTokens)
    ? Math.max(64, Math.min(Math.floor(requestedTokens), MAX_OUTPUT_TOKENS))
    : 900;

  const requestedTemperature = Number(
    body.temperature != null ? body.temperature : 0.5
  );

  const temperature = Number.isFinite(requestedTemperature)
    ? Math.max(0, Math.min(requestedTemperature, 2))
    : 0.5;

  try {
    const answer = await runAI(messages, maxTokens, temperature, env);

    return jsonResponse(
      makeCompletion(answer),
      200
    );
  } catch (error) {
    const status = Number(error && error.status) || 502;
    const message =
      status === 429
        ? "Workers AIが混雑中、または利用回数の上限に達しています。少し待ってからもう一度試してください。"
        : status === 503
          ? "Workers AI Bindingまたはモデルを利用できません。Cloudflareの設定を確認してください。"
          : status === 504
            ? "Workers AIの返答生成が24秒でタイムアウトしました。モデルの混雑状況を確認してください。"
            : "Workers AIの生成に失敗しました。";

    return errorResponse(
      message,
      status,
      getErrorMessage(error) + (error && error.detail ? " / " + error.detail : "")
    );
  }
}

/* ---------- 接続テスト ---------- */

async function runConnectionTest(env) {
  const messages = [
    {
      role: "system",
      content: "日本語で短く回答してください。思考過程は書かないでください。"
    },
    {
      role: "user",
      content: "接続テストです。「接続成功」とだけ返してください。"
    }
  ];

  const answer = await runAI(messages, 32, 0, env);
  return answer;
}

/* ---------- Worker本体 ---------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders()
      });
    }

    const isHealthPath =
      pathname === "/" ||
      pathname === "/health" ||
      pathname === "/v1";

    if (request.method === "GET" && isHealthPath) {
      if (url.searchParams.get("test") === "1") {
        try {
          const answer = await runConnectionTest(env);
          return jsonResponse(
            {
              ok: true,
              service: SERVICE_NAME,
              version: BUILD_VERSION,
              model: MODEL,
              aiBindingConfigured: hasAI(env),
              modelConnectionTest: "success",
              answer: answer.slice(0, 200)
            },
            200
          );
        } catch (error) {
          return errorResponse(
            "Workerは起動していますが、Workers AIの実行テストに失敗しました。",
            Number(error && error.status) || 502,
            getErrorMessage(error) + (error && error.detail ? " / " + error.detail : "")
          );
        }
      }

      return jsonResponse(
        {
          ok: true,
          service: SERVICE_NAME,
          version: BUILD_VERSION,
          provider: "Cloudflare Workers AI",
          model: MODEL,
          aiBindingConfigured: hasAI(env),
          endpoints: {
            health: "GET /health",
            liveTest: "GET /health?test=1",
            chat: "POST /v1/chat/completions"
          },
          note: hasAI(env)
            ? "WorkerとAI Bindingを確認しました。実際の生成テストは /health?test=1 で実行できます。"
            : "Workerは起動していますが、Workers AI Binding「AI」が設定されていません。"
        },
        200
      );
    }

    if (
      request.method === "GET" &&
      (pathname === "/chat/completions" ||
       pathname === "/v1/chat/completions")
    ) {
      return jsonResponse(
        {
          ok: true,
          service: SERVICE_NAME,
          version: BUILD_VERSION,
          endpoint: "POST /v1/chat/completions",
          model: MODEL,
          note: "このURLはゲームからPOSTで呼び出すAI APIです。"
        },
        200
      );
    }

    if (request.method !== "POST") {
      return errorResponse(
        "このURLではGET（状態確認）またはPOST（AI呼び出し）を使用してください。",
        405,
        "method: " + request.method
      );
    }

    if (
      pathname !== "/v1/chat/completions" &&
      pathname !== "/chat/completions"
    ) {
      return errorResponse(
        "APIパスが正しくありません。/v1/chat/completions を使用してください。",
        404
      );
    }

    return handleChat(request, env);
  }
};
