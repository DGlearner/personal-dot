import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type, type Static, type TSchema } from "typebox";

export const string = (maxLength = 500) => Type.String({ minLength: 1, maxLength });
export const object = <T extends Record<string, TSchema>>(shape: T) =>
  Type.Object(shape, { additionalProperties: false });
const result = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) ?? "null" }],
  details: {},
});
export const tool = <T extends TSchema>(
  name: string,
  description: string,
  parameters: T,
  execute: (
    args: Static<T>,
    signal?: AbortSignal,
    callID?: string,
  ) => Promise<unknown>,
): AgentTool<T> => ({
  name,
  label: name,
  description,
  parameters,
  async execute(callID, args, signal) {
    return result(await execute(args, signal, callID));
  },
});
