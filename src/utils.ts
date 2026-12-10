import { createHash, randomUUID } from "node:crypto";

export function id(): string {
  return randomUUID();
}

export function now(): string {
  return new Date().toISOString();
}

export function digest(value: unknown): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value) ?? "undefined";
  return createHash("sha256")
    .update(serialized)
    .digest("hex");
}

export function json(value: unknown): string {
  return JSON.stringify(value);
}
