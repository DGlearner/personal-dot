import type { Dot } from "../types.js";
import { chat } from "./chat.js";
import type { DotDefinition } from "./definition.js";
import { interviewReview } from "./interview-review/index.js";
import { zhuma } from "./zhuma/index.js";

import { resume } from "./resume/index.js";

export const dots: Record<Dot, DotDefinition> = {
  zhuma,
  review: interviewReview,
  chat,
  resume,
};
