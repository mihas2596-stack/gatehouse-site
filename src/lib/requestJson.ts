/** Keep a stalled connection from leaving a booking or card action disabled. */
export async function requestJson<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 45_000,
): Promise<{ response: Response; data: T }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = (async () => {
      const response = await fetch(url, { ...init, signal: controller.signal });
      const data = await response.json() as T;
      return { response, data };
    })();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("request_timeout"));
      }, timeoutMs);
    });
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
