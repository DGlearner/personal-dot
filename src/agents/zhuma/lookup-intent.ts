export function needsInspectHistory(question: string) {
  return /刚才|上一轮|前面(?:说|提|查|读|的)|上文|上述|继续|接着|第[一二三四五六七八九十\d]+个|这(?:个|条|段|些)[^？?]{0,16}|那个|^它/i.test(question.trim());
}

export function isComponentLookup(question: string) {
  return /^(?:(?:请|帮我|解释一下|说说)\s*)*[\p{L}\p{N}_.-]{1,45}\s*(?:在.{1,35}(?:里|中)\s*)?(?:的?(?:作用|用途)(?:是(?:什么|啥))?|有什么作用|干什么用的?|是干(?:什么|啥)的|用来做什么)(?:呢|吗)?[？?。！!]?$/iu.test(question.trim());
}
