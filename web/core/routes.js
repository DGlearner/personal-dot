export function dotPath(dotID, taskID) {
  const slug = dotID === "review" ? "mianshi" : dotID;
  const path = "/dot/" + encodeURIComponent(slug);
  return taskID ? path + "/" + encodeURIComponent(taskID) : path;
}

export function parseDotPath(path) {
  const match = path.match(/^\/dot\/([\w-]+)(?:\/([a-f\d-]+))?\/?$/i);
  if (!match) return;
  const [, slug, taskID] = match;
  return { dotID: slug === "mianshi" ? "review" : slug, taskID };
}
