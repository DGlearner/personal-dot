export const bareConfirmation = (input: string) => /^(?:确认|好的?|可以)[。！!\s]*$/.test(input.trim());

const saveVerb = /落盘|保存|收录|存下来|存到|存入|记到|写入/;
const politePrefix = /^(?:(?:能不能|能否|能|可以(?:执行)?|好[的]?|确认|请|帮我|给我|先|直接|就|麻烦你?|[，,\s])+)/;
const unsupportedIntent = /不要|不用|无需|暂不|先不|别(?:再|急着)?(?:保存|落盘|收录|存)|如果|假如|假设|假定|例如|比如|示例|如何|怎么|怎样|为什么|是否|要不要|有没有|什么|哪些|条件|保存过|已(?:经)?保存|(?:保存|落盘|收录)(?:好)?(?:后|了吗|了么|成功)|能否撤销/;
const titleClause = /(?:^|[，,。；;！？!?\n])\s*(?:(?:然后|再|并且|顺便)\s*)?(?:标题|名字|名称)(?:就)?(?:写成|改为|设为|用|为|叫|是|[：:])\s*/;
const untitledReference = /^(?:(?:前面|上面|刚才|之前|本轮|这轮|这次|上一轮)(?:的)?)?(?:(?:这|那)(?:一)?份)?(?:面经|复盘(?:稿)?|草稿|(?:这(?:一)?|前半)部分(?:内容)?|内容)?$/;

const unquote = (text: string) => text.trim().replace(/^[「『《“"](.+)[」』》”"]$/, "$1").trim();
const normalize = (text: string) => unquote(text).normalize("NFKC").toLowerCase().replace(/\s+/g, "");

export function parseReviewSave(input: string): { target?: string; title?: string } | undefined {
  const text = input.trim().replace(/\r\n/g, "\n");
  const titleMatch = titleClause.exec(text);
  const commandText = titleMatch ? text.slice(0, titleMatch.index) : text;
  const command = commandText.replace(politePrefix, "");
  const action = saveVerb.exec(command);
  if (!action || !action[0]) return;
  const before = command.slice(0, action.index).trim();
  if (before && !/^(?:把|将)[^。！？!?\r\n]{1,160}$/.test(before)) return;
  const after = command.slice(action.index + action[0].length);
  const rename = /^(为|成)[：:\s]*/.exec(after);
  const rawSource = rename ? "" : after.split(/[，,。；;！!\n]/, 1)[0]!;
  const sentence = rename ? command.slice(0, action.index + action[0].length) : command;
  if (unsupportedIntent.test(sentence) || /(?:不|别|无需|不用)\s*$/.test(before) ||
      /(?:原理|机制|流程)(?:是什么|是啥)?[？?。！!]*$/.test(sentence)) return;
  const remainder = rename ? "" : after.slice(rawSource.length);
  if (remainder && !/^[。！!\s]*$/.test(remainder) &&
      !/^(?:[，,。；;]\s*(?:我)?(?:再|之后|稍后)(?:给你|发你|贴)(?:后半部分|剩余内容)(?:的)?[。！!]*|\s*\n\s*顺便起个合适标题[。！!]*)$/.test(remainder)) return;
  if (/[？?吗么][？?。！!\s]*$/.test(rawSource) &&
      !/^(?:能不能|能否|能|可以|请|帮我|麻烦)/.test(commandText.trim())) return;
  const titleText = titleMatch ? text.slice(titleMatch.index + titleMatch[0].length)
    : rename ? after.slice(rename[0].length) : undefined;
  const titleValue = titleText?.trim().replace(/[。！!]+$/, "");
  const title = titleValue === undefined ? undefined : unquote(titleValue);
  if (titleValue !== undefined && (!title || title.length > 160 || /[\r\n？?；;]/.test(title) ||
      (title === titleValue && /[，,。]|^(?:不要|别|暂不|什么是|为什么|如何|怎么)|(?:不要|不用|先不|暂不|别再?)(?:保存|落盘|收录|执行)/.test(title)))) return;
  const tail = rawSource.trim().replace(/(?:到|在|进|入)?(?:工作区(?:长期)?记忆|长期记忆|工作区)(?:里|中)?$/, "")
    .replace(/^(?:一下|一份)(?=\s|$)/, "").replace(/(?:一下|了|吧|吗|么|[？?])+$/, "").trim();
  if (before && tail) return;
  const source = before ? before.replace(/^(?:把|将)\s*/, "") : tail;
  const target = untitledReference.test(source.replace(/\s/g, "")) ||
    /^(?:上面|前面|刚才)?这份[一二三四五六七八九十\d]+组$/.test(source)
    ? undefined : unquote(source.replace(/(?:的)?(?:那|这)(?:一)?份(?:面经|复盘|草稿)?$/, ""));
  return { target, title };
}

export function requestsReviewSave(input: string) {
  return parseReviewSave(input) !== undefined;
}

export function matchingDrafts<T extends { id: string; title: string }>(drafts: T[], input: string) {
  const save = parseReviewSave(input);
  if (save) return matchReviewSaveTarget(drafts, save.target);
  const key = normalize(input);
  return drafts.filter(({ id, title }) => input.includes(id) || (!!title && key.includes(normalize(title))));
}

export function matchReviewSaveTarget<T extends { id: string; title: string }>(drafts: T[], target?: string) {
  if (!target) return [];
  const key = normalize(target);
  const exact = drafts.filter(({ id, title }) => id === target || normalize(title) === key);
  if (exact.length) return exact;
  const keyword = key.replace(/(?:面经|复盘(?:稿)?|草稿)$/, "");
  return keyword.length >= 2 ? drafts.filter(({ title }) => normalize(title).includes(keyword)) : [];
}

export const reviewMemoryRequest = (input: string) =>
  requestsReviewSave(input) || /(?:检索|搜索|查找|查看|列出|打开|找一下|有哪些).{0,40}(?:面经|复盘)/.test(input);
