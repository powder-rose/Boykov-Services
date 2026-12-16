import { request } from "node:http";
import { modelId } from "./gateway.js";

function unavailable(code) {
  const messages = {
    NO_KEY: "ИИ отключён. Повторите запуск Start-Lab.ps1 ai.",
    BUSY: "Дождитесь окончания предыдущего запроса.",
    HTTP_401: "Шлюз не принял ключ. Повторите подключение.",
    HTTP_403: "Шлюз запретил доступ к модели.",
    HTTP_429: "Шлюз ограничил запросы. Проверьте лимиты.",
    HTTP_400: "Шлюз отклонил формат запроса. Проверьте поддержку изображений.",
    OUTPUT_LIMIT: "Ответ модели не поместился в лимит.",
    TIMEOUT: "Шлюз не ответил вовремя. Повторите запрос позже.",
    BAD_RESPONSE: "Ответ модели не прошёл проверку. Введите описание вручную.",
  };
  return Object.assign(
    new Error(messages[code] || "Нет ответа от ИИ. Сохраняется ручной режим."),
    { status: code === "BUSY" ? 429 : 503 },
  );
}

export function aiClient(socketPath = "/bridge/ai.sock") {
  function call(path, body) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path,
          method: body ? "POST" : "GET",
          agent: false,
          signal: AbortSignal.timeout(body ? 98000 : 1500),
        },
        async (res) => {
          try {
            let text = "";
            res.setEncoding("utf8");
            for await (const part of res) {
              text += part;
              if (text.length > 16384) throw Error();
            }
            const data = JSON.parse(text);
            if (res.statusCode === 200) resolve(data);
            else reject(unavailable(data.code));
          } catch {
            reject(unavailable());
          }
        },
      );
      req.on("error", () => reject(unavailable()));
      req.end(body);
    });
  }
  return {
    enabled: async () =>
      await call("/status").then(
        (r) => r.model === modelId,
        () => false,
      ),
    describe: (image) => call("/describe", image),
    select: (task) => call("/select", JSON.stringify(task)),
  };
}
