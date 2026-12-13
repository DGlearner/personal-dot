export const state = {
  dot: "zhuma",
  room: false,
  groupDirectory: false,
  groupID: null,
  customDots: [],
  dotSettings: {},
  dotCapabilities: {},
  models: { defaultID: null, overrides: {}, choices: [] },
  groups: [],
  tasks: [],
  sessionStats: null,
  task: null,
  cursor: 0,
  stream: null,
  evidenceFrom: null,
  resumeSource: null,
  generation: 0,
  pending: false,
};
export const labels = {
  created: "待启动",
  planning: "准备中",
  executing: "执行中",
  verifying: "测试中",
  awaiting_user: "等待处理",
  ready_for_review: "待审核",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
export const runningStatuses = ["planning", "executing", "verifying"];
export const toolLabels = {
  list_repo_files: "查看仓库文件",
  search_repo: "搜索源码",
  read_repo_lines: "阅读源码",
  find_repo_evidence: "查找相关源码片段",
  record_evidence: "整理查证依据",
  read_worktree_file: "读取待修改文件",
  apply_patch: "修改文件",
  get_diff: "检查代码差异",
  run_command: "运行验证",
  search_memory: "查看相关记忆",
  record_resume: "整理简历项目经历",
  record_review: "整理复盘反馈",
  save_interview_memory: "保存面经",
  ask_user: "整理待确认问题",
  ask_dot: "询问群成员",
};
export const errors = {
  REVIEW_DRAFT_STALE: "这个草稿版本已有更新，请刷新工作区并选择最新版本。",
  REQUEST_FAILED: "请求失败，请检查仓库路径或服务。",
  OPERATION_UNKNOWN: "上次操作结果待核对。",
  PATH_FORBIDDEN: "请选择仓库内允许的相对路径。",
  REPOSITORY_REQUIRED: "请先在右侧任务配置中选择或登记一个仓库。",
  GITHUB_LINK_INVALID: "请输入公开 GitHub 仓库链接或带完整 SHA 的提交链接。",
  GITHUB_FETCH_FAILED: "无法读取 GitHub 仓库。请检查网络，以及仓库和提交是否公开可访问。",
  MODEL_NOT_AVAILABLE: "这个模型已不在服务端配置中，请重新加载页面。",
  PDF_BUSY: "当前正在处理其他 PDF，请稍后重试。",
  OCR_BUSY: "当前正在执行 OCR 识别，请稍后重试。",
  OCR_TIMEOUT: "PDF OCR 识别超时，请减少页数或稍后重试。",
};

const builtInDots = [
  { id: "zhuma", name: "筑码" },
  { id: "review", name: "面试复盘" },
  { id: "resume", name: "简历" },
];
export const availableDots = () => [...builtInDots, ...state.customDots].map((dot) => ({
  ...dot,
  name: state.dotSettings[dot.id]?.name ?? dot.name,
}));
export const getDot = (id) => availableDots().find((entry) => entry.id === id);
export function dotModel(id) {
  const { defaultID, overrides, choices } = state.models;
  const selection = state.dotSettings[id]?.modelID;
  const fallback = overrides[id] ?? (["zhuma", "review", "resume"].includes(id) ? null : overrides.chat) ?? defaultID;
  return choices.includes(selection) ? selection : fallback;
}
export const getGroup = () => state.groups.find(({ id }) => id === state.groupID);
export const taskDot = (task) => task.customDotID ?? task.dotID;

export const profileHash = "#settings/profile";
