export const bareConfirmation = (input: string) => /^(?:确认|好的?|可以)[。！!\s]*$/.test(input.trim());

export function requestsReviewSave(input: string) {
  const text = input.trim();
  const politeLine = text.split(/\r?\n/).some((line) =>
    /^(?:能否|能不能|能|可以)(?:请|帮我)?[^。？！?\n]*(?:落盘|保存|收录|存下来)[吗么？?\s]*$/.test(line.trim()));
  if (/不要|不用|无需|暂不|先不|别(?:再|帮我)?(?:存|保存|收录|落盘)|如果|假如|假设|如何|怎么|为什么|是否|要不要|有没有|保存过|已(?:经)?保存|保存(?:好)?后|(?:保存|落盘|收录)(?:了)?[吗么]/.test(text.replace(/^(?:能否|能不能|能|可以)(?:请|帮我)/, "")) &&
      (!politeLine || /不要|不用|无需|暂不|先不|别|如果|假如|假设|如何|怎么|为什么|保存过|已(?:经)?保存/.test(text))) return false;
  if (/不要|不用|别|假如|如果|假设/.test(text)) return false;
  return text.split(/\r?\n/).some(line => /^(?:(?:能不能|能否|能|可以|好[的]?|确认|执行|请|帮我|先|直接|就|麻烦你?|[，,\s])+)?(?:(?:把|将)[^。？！?]{0,65})?(?:落盘|保存|收录|存下来|存到|存入|记到|写入)/.test(line.trim()));
}

export const reviewMemoryRequest = (input: string) =>
  requestsReviewSave(input) || /(?:检索|搜索|查找|查看|列出|打开|找一下|有哪些).{0,40}(?:面经|复盘)/.test(input);

