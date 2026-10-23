import { LinearClient } from "@linear/sdk";

export type LinearIssue = {
  key: string;
  title: string;
  description: string;
  // The name of the workflow state, for example "Todo".
  status: string;
  team: string;
  branch: string;
};

export type LinearPort = {
  getIssue: (key: string) => Promise<LinearIssue>;
  // Moves the issue to the workflow state of its team with this name.
  setStatus: (key: string, stateName: string) => Promise<void>;
  comment: (key: string, body: string) => Promise<void>;
  // Replaces the description of the issue with this Markdown.
  setDescription: (key: string, markdown: string) => Promise<void>;
};

export function createLinear(apiKey: string): LinearPort {
  const sdk = new LinearClient({ apiKey });

  async function issue(key: string) {
    try {
      return await sdk.issue(key);
    } catch (err) {
      throw new Error(`Linear could not get ${key}: ${err instanceof Error ? err.message : err}`);
    }
  }

  return {
    async getIssue(key) {
      const found = await issue(key);
      const [state, team] = await Promise.all([found.state, found.team]);
      return {
        key: found.identifier,
        title: found.title,
        description: found.description ?? "",
        status: state?.name ?? "",
        team: team?.key ?? "",
        branch: found.branchName,
      };
    },

    async setStatus(key, stateName) {
      const found = await issue(key);
      const team = await found.team;
      if (!team) throw new Error(`Linear issue ${key} has no team.`);
      const states = await team.states({ filter: { name: { eq: stateName } } });
      const state = states.nodes[0];
      if (!state) throw new Error(`Linear team ${team.key} has no status "${stateName}".`);
      const res = await sdk.updateIssue(found.id, { stateId: state.id });
      if (!res.success) throw new Error(`Linear did not move ${key} to ${stateName}.`);
    },

    async comment(key, body) {
      const found = await issue(key);
      const res = await sdk.createComment({ issueId: found.id, body });
      if (!res.success) throw new Error(`Linear did not add the comment to ${key}.`);
    },

    async setDescription(key, markdown) {
      const found = await issue(key);
      const res = await sdk.updateIssue(found.id, { description: markdown });
      if (!res.success) throw new Error(`Linear did not change the description of ${key}.`);
    },
  };
}
