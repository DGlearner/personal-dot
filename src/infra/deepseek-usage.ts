import { createAssistantMessageEventStream, type Usage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

type RawUsage = { input: number; output: number; total: number; hit?: number; miss?: number };
type MeasuredUsage = Usage & { deepseekUsage?: RawUsage | null };

function tokenCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function fields(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function readUsage(event: unknown): RawUsage | undefined {
  const chunk = fields(event);
  const response = fields(chunk?.response);
  const usage = fields(chunk?.usage ?? response?.usage);
  if (!usage) return;
  const input = tokenCount(usage.prompt_tokens ?? (response ? usage.input_tokens : undefined));
  const output = tokenCount(usage.completion_tokens ?? (response ? usage.output_tokens : undefined));
  const total = tokenCount(usage.total_tokens);
  if (input === undefined || output === undefined || total === undefined) return;
  const hit = tokenCount(usage.prompt_cache_hit_tokens ??
    (response ? fields(usage.input_tokens_details)?.cached_tokens : undefined));
  const miss = tokenCount(usage.prompt_cache_miss_tokens);
  return {
    input, output, total,
    hit: hit !== undefined && hit <= input ? hit : undefined,
    miss: miss !== undefined && miss <= input ? miss : undefined,
  };
}

export function deepSeekUsage(usage: Usage) {
  return (usage as MeasuredUsage).deepseekUsage;
}

export function withDeepSeekUsage(next: StreamFn): StreamFn {
  return async (model, context, options) => {
    let reported: RawUsage | undefined;
    const original = await next(model, context, {
      ...options,
      async onProviderStreamEvent(event, providerModel) {
        reported = readUsage(event) ?? reported;
        await options?.onProviderStreamEvent?.(event, providerModel);
      },
    });
    const stream = createAssistantMessageEventStream();
    const measured = (usage: Usage): MeasuredUsage => ({
      ...usage,
      deepseekUsage: reported ?? null,
      input: (reported?.input ?? 0) - (reported?.hit ?? 0),
      output: reported?.output ?? 0,
      totalTokens: reported?.total ?? 0,
      cacheRead: reported?.hit ?? 0,
      cacheWrite: 0,
    });
    void (async () => {
      for await (const event of original) {
        if (event.type === "done") {
          stream.push({ ...event, message: { ...event.message, usage: measured(event.message.usage) } });
          return;
        } else if (event.type === "error") {
          stream.push({ ...event, error: { ...event.error, usage: measured(event.error.usage) } });
          return;
        } else {
          stream.push(event);
        }
      }
      const message = await original.result();
      stream.end({ ...message, usage: measured(message.usage) });
    })();
    return stream;
  };
}
