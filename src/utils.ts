import { createHash, randomUUID } from "node:crypto";

export function id(): string {
  return randomUUID();
}

export function now(): string {
  return new Date().toISOString();
}

export function digest(value: unknown): string {
  return createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
}

export function json(value: unknown): string {
  return JSON.stringify(value);
}

export function parseJSON<T>(value: string): T {
  return JSON.parse(value) as T;
}
