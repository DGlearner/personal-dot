import { errors } from "./state.js";

export async function api(path, payload) {
  const response = await fetch(
    path,
    payload === undefined
      ? undefined
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify(payload),
        },
  );
  const data = await response.json();
  if (!response.ok)
    throw new Error(errors[data.error] ?? data.error ?? "请求失败");
  return data;
}
