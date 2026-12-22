const instructions = "Ты голосовой помощник Groq. " +
  "Отвечай на русском языке, естественно и дружелюбно. " +
  "Учитывай предыдущий разговор, вопросы пользователя и свои ответы. " +
  "Если пользователь говорит продолжи, продолжай предыдущую мысль. " +
  "Отвечай содержательно, чтобы текст было удобно слушать. " +
  "Не используй Markdown, таблицы и специальные символы. " +
  "Не повторяй уже сказанное без необходимости.";

function clipBytes(value, limit) {
  let result = "";
  let size = 0;
  for (const char of value) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (size + bytes > limit) break;
    result += char;
    size += bytes;
  }
  return result;
}

function readHistory(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(m => m && (m.role === "user" || m.role === "assistant") &&
    typeof m.content === "string").slice(-8).map(m => ({
      role: m.role, content: clipBytes(m.content, 400)
    }));
}

function saveHistory(history, command, reply) {
  const messages = [...history,
    { role: "user", content: clipBytes(command, 400) },
    { role: "assistant", content: clipBytes(reply, 400) }];
  while (Buffer.byteLength(JSON.stringify({ history: messages }), "utf8") > 950 && messages.length > 2) {
    messages.splice(0, 2);
  }
  while (Buffer.byteLength(JSON.stringify({ history: messages }), "utf8") > 950) {
    const longest = messages.reduce((a, b) => a.content.length >= b.content.length ? a : b);
    longest.content = Array.from(longest.content).slice(0, -1).join("");
  }
  return messages;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  if (!process.env.WEBHOOK_SECRET || req.query?.token !== process.env.WEBHOOK_SECRET) {
    return res.status(403).end();
  }
  const body = req.body || {};
  const fresh = body.session?.new === true;
  const history = fresh ? [] : readHistory(body.state?.session?.history);
  const command = typeof body.request?.command === "string" ? body.request.command.trim() : "";
  const answer = (text, saved = history) => res.status(200).json({
    version: "1.0", response: { text, end_session: false }, session_state: { history: saved }
  });
  if (!command) return answer(fresh ? "Привет! О чём поговорим?" : "Я слушаю тебя.");
  if (!process.env.GROQ_API_KEY?.trim()) return answer("Не настроен ключ Groq.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3900);
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      signal: controller.signal,
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
        messages: [{ role: "system", content: instructions }, ...history, { role: "user", content: command }],
        max_completion_tokens: 1200
      })
    });
    if (!response.ok) return answer(`Ошибка Groq. Код HTTP ${response.status}.`);
    const data = await response.json();
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) return answer("Groq не вернул текст ответа.");
    const reply = Array.from(text.trim()).slice(0, 1000).join("");
    return answer(reply, saveHistory(history, command, reply));
  } catch {
    return answer(controller.signal.aborted ? "Groq не успел ответить. Попробуй ещё раз." : "Ошибка соединения с Groq.");
  } finally {
    clearTimeout(timer);
  }
}
