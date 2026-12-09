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
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(errors[data.error] ?? data.error ?? "请求失败");
    error.code = data.error;
    error.status = response.status;
    throw error;
  }
  return data;
}
