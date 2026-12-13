// USD per million tokens. https://api-docs.deepseek.com/quick_start/pricing
const flash = { cached: 0.003, uncached: 0.15, output: 0.6 };
const pro = { cached: 0.022, uncached: 0.66, output: 1.98 };
const rates = new Map([
  ["deepseek-flash", flash],
  ["deepseek-v4-flash", flash],
  ["deepseek-v4-flash-vision-exp", flash],
  ["deepseek-v4-pro", pro],
]);

// Mainland China public holiday periods for 2026, in local calendar dates.
const holidays = [
  ["2026-01-01", "2026-01-03"],
  ["2026-02-15", "2026-02-23"],
  ["2026-04-04", "2026-04-06"],
  ["2026-05-01", "2026-05-05"],
  ["2026-06-19", "2026-06-21"],
  ["2026-09-25", "2026-09-27"],
  ["2026-10-01", "2026-10-07"],
];

export function isDeepSeekModel(model: { baseUrl: string; provider?: string }) {
  return model.provider === "deepseek" || URL.parse(model.baseUrl)?.origin === "https://api.deepseek.com";
}

export function estimateDeepSeekCost(
  model: { id: string; baseUrl: string; provider?: string },
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
  startedAt: Date,
) {
  const rate = rates.get(model.id);
  if (!rate || !isDeepSeekModel(model)) return;
  if (!Number.isFinite(startedAt.getTime())) return;
  const { input, output, cacheRead, cacheWrite } = usage;
  const values = [input, output, cacheRead, cacheWrite];
  if (values.some((value) => !Number.isFinite(value) || value < 0)) return;
  if (input + output + cacheRead + cacheWrite === 0) return;

  const china = new Date(startedAt.getTime() + 8 * 60 * 60 * 1000);
  const date = china.toISOString().slice(0, 10);
  const day = china.getUTCDay();
  const hour = china.getUTCHours();
  const weekday = day >= 1 && day <= 5;
  const peakHour = (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
  const holiday = holidays.some(([from, through]) => date >= from! && date <= through!);
  const peak = weekday && peakHour && !holiday;
  const multiplier = (peak ? 2 : 1) / 1_000_000;
  const inputCost = ((input + cacheWrite) * rate.uncached + cacheRead * rate.cached) * multiplier;
  const outputCost = output * rate.output * multiplier;
  return {
    tier: peak ? "peak" : "off_peak",
    cost: { input: inputCost, output: outputCost, total: inputCost + outputCost },
  };
}
