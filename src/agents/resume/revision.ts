const numberedHighlight = /^(?:(?:请|帮我|可以)\s*)*(?:把\s*)?第([一二三四五六七八九十零\d]+)条\s*/;
const shortening = /(?:(?:改|写得)\s*)?(?:更|再)?简?短(?:一?点|一些)?(?:吧|可以吗)?[。！!？?\s]*$/;
export const shortenHighlight = new RegExp(numberedHighlight.source + shortening.source);
const editHighlight = /^(?:改|换成|写成|压缩|精简|润色|重写)/;
export const editDraft = /^(?:(?:请|帮我|给我|可以)\s*)*(?:再\s*)?(?:修改|改写|润色|重写|更新|精简|压缩|(?:把)?(?:这段|这个条目)(?:改|压缩|精简|润色|重写)|(?:再|更)(?:简短|精简|具体)一点)/;

export function requestedHighlight(message: string) {
  const match = numberedHighlight.exec(message);
  if (!match) return;
  const action = message.slice(match[0].length);
  const shorten = shortenHighlight.test(message);
  if (!shorten && !editHighlight.test(action)) return;
  const ordinal = match[1]!;
  const index = /^\d+$/.test(ordinal) ? Number(ordinal) - 1 : ["一", "二", "三", "四"].indexOf(ordinal);
  return { index, shorten };
}
