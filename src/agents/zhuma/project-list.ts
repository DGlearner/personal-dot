export function asksForRegisteredProjects(input: string) {
  const question = input.trim().replace(/[\s，。！？、?!]+/g, "")
    .replace(/^(?:(?:请问|请|帮我|你|现在|目前))+/, "")
    .replace(/(?:现在|目前)$/, "")
    .replace(/了$/, "");
  return /^(?:(?:能够|能|可以)?(?:识别到?|看得到|看到|访问|读取|查到|分析|查看)(?:了)?(?:哪些|哪几个|什么|几个)(?:本地|已登记的?)?(?:项目|仓库)|(?:有哪些|有什么)已登记的?(?:项目|仓库)|(?:列出|显示)(?:所有)?(?:已登记的?)?(?:项目|仓库))$/.test(question);
}
