import type { FastifyInstance } from "fastify";
import type { Store } from "../infra/db.js";
import type { OperationHandler } from "./operation.js";
import { input, object, string } from "./request.js";

type Profile = { id: string; displayName: string };
const profileID = "local";

export function registerProfileRoutes(
  app: FastifyInstance,
  store: Store,
  operation: OperationHandler,
) {
  app.get("/api/profile", async () => ({
    displayName: store.get<Profile>("profile", profileID)?.displayName ?? "",
  }));

  app.post("/api/profile", async (request) => {
    const { displayName } = input(request, object({ displayName: string(60) }));
    return operation(request, "profile/" + profileID, false, () => {
      const profile = store.put<Profile>("profile", { id: profileID, displayName: displayName.trim() });
      return { displayName: profile.displayName };
    });
  });
}
