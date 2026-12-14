import assert from "node:assert/strict";
import { createApp } from "../../src/server.js";
import { GitWorkspace } from "../../src/infra/git.js";
import { syntheticTask, withStore, type RunCase } from "./support.js";

export async function contractCases(runCase: RunCase) {
  await runCase("HTTP 契约", "edit-forbidden-readonly-diff", "生产模块", () => withStore(async (store) => {
    const app = createApp({ store, git: new GitWorkspace() });
    const headers = { host: "localhost", "idempotency-key": "offline-edit-check" };
    try {
      const create = await app.inject({
        method: "POST", url: "/api/tasks", headers, payload: { mode: "edit", prompt: "修改合成项目" },
      });
      assert.equal(create.statusCode, 403, create.body);
      const legacy = store.saveTask({ ...syntheticTask("inspect", "legacy-edit"), mode: "edit", status: "ready_for_review" });
      const path = "/api/tasks/" + legacy.id;
      for (const action of ["authorize", "runs", "revalidate", "commit", "confirm"]) {
        const response = await app.inject({ method: "POST", url: path + "/" + action, headers, payload: {} });
        assert.equal(response.statusCode, 403, action + " " + response.body);
      }
      const diff = await app.inject({ url: path + "/diff", headers });
      assert.equal(diff.statusCode, 200, diff.body);
      assert.deepEqual(diff.json(), { diff: "", diffDigest: null });
    } finally {
      await app.close();
    }
  }));
}
