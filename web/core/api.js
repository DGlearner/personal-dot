import { errors } from "./state.js";

export async function api(path, payload, key = payload === undefined ? undefined : crypto.randomUUID()) {
  const response = await fetch(
    path,
    payload === undefined
      ? undefined
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify(payload),
        },
  );
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok || data === null) {
    const code = data?.error;
    const error = new Error(errors[code] ?? code ?? "请求失败");
    error.code = code;
    error.status = response.status;
    throw error;
  }
  return data;
}
