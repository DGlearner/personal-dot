import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

function checkWorkspace(db) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version !== 1) throw new Error("不支持此工作区数据库版本");
  for (const table of ["records", "timeline"]) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
      throw new Error("缺少工作区数据表 " + table);
  }
  db.prepare("SELECT kind, id, data FROM records LIMIT 0").all();
  db.prepare("SELECT seq, task, data FROM timeline LIMIT 0").all();
}

// Use SQLite's online backup API so committed WAL pages are included.
// Only publish a checked, self-contained snapshot to a new filename.
export async function snapshot(source, destination) {
  function ensureVacant() {
    if (["", "-wal", "-shm", "-journal"].some(suffix => existsSync(destination + suffix)))
      throw new Error("目标数据库或日志已存在，拒绝覆盖");
  }
  ensureVacant();
  const db = new DatabaseSync(source, { readOnly: true });
  let staging;
  try {
    checkWorkspace(db);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    staging = await mkdtemp(join(dirname(destination), ".snapshot-"));
    const file = join(staging, "copy.sqlite");
    await backup(db, file);
    await chmod(file, 0o600);
    const copy = new DatabaseSync(file);
    try {
      copy.exec("PRAGMA journal_mode=DELETE");
      checkWorkspace(copy);
      if (copy.prepare("PRAGMA quick_check").get().quick_check !== "ok")
        throw new Error("备份完整性检查失败");
      copy.exec("PRAGMA journal_mode=WAL");
    } finally {
      copy.close();
    }
    ensureVacant();
    // Unlike rename, link fails atomically if a concurrent start created the target.
    await link(file, destination);
  } finally {
    db.close();
    if (staging) await rm(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, path, ...rest] = process.argv.slice(2);
  const live = resolve(".runtime/personal-dot.sqlite");
  try {
    if (!["backup", "restore"].includes(action) || rest.length || (action === "restore" && !path))
      throw new Error("使用 npm run backup 或 npm run restore -- <备份文件>");
    const file = resolve(path || ".runtime/backups/personal-dot-" + new Date().toISOString().replaceAll(":", "-") + ".sqlite");
    const destination = action === "backup" ? file : live;
    await snapshot(action === "backup" ? live : file, destination);
    console.log(action === "backup" ? "已备份" : "已恢复", destination);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
