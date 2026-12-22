import { createHash } from "node:crypto";

const fingerprint = value => typeof value === "string" && value.length
  ? createHash("sha256").update(value).digest("hex").slice(0, 16)
  : null;

const hasId = value => typeof value === "string" && value.length > 0;

// Only explicitly selected metadata may enter diagnostic logs.
function diagnose(fields) {
  if (process.env.ALICE_DIAGNOSTICS === "1") {
    console.info(JSON.stringify({ event: "alice_context", ...fields }));
  }
}

// Keep failure logs independent of the diagnostic flag. Never log API bodies.
function logFailure(reason, status = null) {
  console.error(JSON.stringify({ event: "xai_failure", reason, status }));
}

// Temporary troubleshooting labels contain no credentials or provider messages.
function failureText(reason, status = null, field = null) {
  if (process.env.ALICE_DIAGNOSTICS === "0") {
    return "Не получилось получить ответ. Попробуй ещё раз.";
  }
  const label = Number.isInteger(status) && status >= 100 && status <= 599
    ? `HTTP ${status}` : reason;
  return `Ошибка подключения к Grok. Код ${label}.${field ? ` Параметр ${field}.` : ""}`;
}

// Error messages may contain request data. Only return known parameter names.
async function errorField(response) {
  try {
    const body = await response.json();
    const field = body?.error?.param ?? body?.param;
    return ["model", "input", "instructions", "max_output_tokens", "store", "previous_response_id"].includes(field)
      ? field : null;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).end();
  }

  if (req.query.token !== process.env.WEBHOOK_SECRET) {
    return res.status(403).end();
  }

  const body = req.body || {};
  const session = body.session || {};
  const state = body.state?.session || {};
  const command = typeof body.request?.command === "string" ? body.request.command.trim() : "";
  const previousId = !session.new && hasId(state.response_id) ? state.response_id : null;

  diagnose({
    phase: "request",
    sessionNewPresent: typeof session.new === "boolean",
    sessionNew: typeof session.new === "boolean" ? session.new : null,
    statePresent: body.state != null,
    sessionStatePresent: body.state?.session != null,
    responseIdPresent: hasId(state.response_id),
    responseIdHash: fingerprint(state.response_id),
    sessionIdHash: fingerprint(session.session_id)
  });

  const answer = (text, responseId = null) => {
    diagnose({
      phase: "alice_response",
      sessionStatePresent: true,
      responseIdPresent: hasId(responseId),
      responseIdHash: fingerprint(responseId),
      sessionIdHash: fingerprint(session.session_id)
    });
    return res.status(200).json({
      version: "1.0",
      response: {
        text,
        end_session: false
      },
      session_state: {
        response_id: responseId
      }
    });
  };

  // Новая сессия — забываем предыдущий разговор
  if (session.new && !command) {
    return answer("Привет! Я Grok. О чём поговорим?");
  }

  if (!command) {
    return answer(
      "Я слушаю тебя. Что хочешь узнать?",
      previousId
    );
  }

  if (!process.env.XAI_API_KEY?.trim()) {
    logFailure("missing_api_key");
    return answer(failureText("нет ключа XAI_API_KEY"), previousId);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3900);

  try {
    const payload = {
      model: process.env.XAI_MODEL || "grok-4.7",

      input: [{ role: "system", content:
        "Ты Grok, голосовой помощник xAI. " +
        "Отвечай на русском языке, естественно и дружелюбно. " +
        "Обязательно учитывай весь предыдущий разговор. " +
        "Помни вопросы пользователя и свои предыдущие ответы. " +
        "Если пользователь говорит продолжи, продолжай предыдущую мысль. " +
        "Отвечай содержательно, но так, чтобы текст было удобно слушать. " +
        "Не используй Markdown, таблицы и специальные символы. " +
        "Не повторяй уже сказанное без необходимости."
      }, { role: "user", content: command }],

      max_output_tokens: 1200,
      store: true
    };

    // Продолжаем предыдущий разговор
    if (previousId) {
      payload.previous_response_id = previousId;
    }

    diagnose({
      phase: "xai_request",
      previousResponseIdPresent: hasId(payload.previous_response_id),
      previousResponseIdHash: fingerprint(payload.previous_response_id),
      sessionIdHash: fingerprint(session.session_id)
    });

    const response = await fetch(
      "https://api.x.ai/v1/responses",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${process.env.XAI_API_KEY}`
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      }
    );

    if (!response.ok) {
      logFailure("http_error", response.status);
      const field = await errorField(response);
      return answer(
        failureText("ошибка API", response.status, field),
        previousId
      );
    }

    const data = await response.json();
    diagnose({
      phase: "xai_response",
      newIdPresent: hasId(data.id),
      newIdHash: fingerprint(data.id),
      sessionIdHash: fingerprint(session.session_id)
    });

    const text = data.output
      ?.flatMap(item => item.content || [])
      .filter(item => item.type === "output_text")
      .map(item => item.text)
      .join(" ")
      .trim();

    if (!text || !hasId(data.id)) {
      logFailure("empty_or_incomplete_response");
      return answer(
        failureText("нет текста или ID ответа"),
        previousId
      );
    }

    return answer(text.slice(0, 1000), data.id);

  } catch (error) {
    logFailure(controller.signal.aborted ? "timeout" : "request_or_parse_error");
    return answer(
      failureText(controller.signal.aborted ? "тайм-аут" : "ошибка сети или формата"),
      previousId
    );
  } finally {
    clearTimeout(timeout);
  }
}
