export class ApiError extends Error {
  public status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
export async function api<T>(
  url: string,
  options: RequestInit = {},
  accepts?: (data: T) => boolean,
): Promise<T> {
  const response = await fetch(`/api${url}`, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body instanceof FormData
        ? {}
        : { "Content-Type": "application/json" }),
      "X-Boykov-Request": "1",
      ...options.headers,
    },
  });
  const data = await response.json().catch(() => undefined);
  options.signal?.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401 && url !== "/auth/login")
      window.dispatchEvent(new Event("session-expired"));
    throw new ApiError(
      typeof data?.error === "string" && data.error
        ? data.error
        : "Не удалось выполнить запрос",
      response.status,
    );
  }
  if (data == null || (accepts && !accepts(data))) {
    throw new Error("Сервер вернул неполный ответ.");
  }
  return data as T;
}
export const post = <T>(
  url: string,
  body: unknown,
  accepts?: (data: T) => boolean,
) => api<T>(url, { method: "POST", body: JSON.stringify(body) }, accepts);
export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Не удалось выполнить запрос";
export const dateTime = (date: string, includeYear = false) =>
  new Intl.DateTimeFormat("ru", {
    ...(includeYear ? { year: "numeric" as const } : {}),
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Moscow",
  }).format(new Date(date));
export const number = (value: number | string = 0) =>
  typeof value === "number" ? value.toLocaleString("ru-RU") : value;
