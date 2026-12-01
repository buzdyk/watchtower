import type { OpsAction, Team } from "@watchtower/contract";
import { PROJECT_RELEASE_STEPS } from "./ops-project-release.ts";

// The first message of a resume after the supervisor stopped before the turn of the ops run ended.
export const OPS_RESTART_PROMPT = [
  "The supervisor restarted before your last turn ended.",
  "Call op_check and op_health to read the state. When op_execute ran in the last turn, it does not run again.",
  "A command that ran in the last turn has no result now. Then call op_finish with status failed, and give the state that op_health reads.",
  "When op_execute did not run, continue the steps of the action.",
].join("\n");

// The resume of a release of a project. Its tools have no op_health and no op_resolve, and its fetch only moves the
// refs of origin, so op_execute runs it again.
export const PROJECT_RELEASE_RESTART_PROMPT = [
  "The supervisor restarted before your last turn ended. A command that ran in the last turn has no result now.",
  "The fetch only moves the refs of origin, so op_execute runs it again.",
  ...PROJECT_RELEASE_STEPS.slice(2),
  "Do the steps in this order.",
].join("\n");

// The restart prompt of the action for a supervisor of the team. The runner of a project has op_health, so it gets
// the prompt of WT.
export function opsRestartPrompt(action: OpsAction, team: Team = "WT"): string {
  return team !== "WT" && action === "release" ? PROJECT_RELEASE_RESTART_PROMPT : OPS_RESTART_PROMPT;
}
