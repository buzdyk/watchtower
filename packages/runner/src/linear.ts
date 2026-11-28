import {
  AuthenticationLinearError,
  ForbiddenLinearError,
  InvalidInputLinearError,
  LinearClient,
  LinearGraphQLClient,
  UsageLimitExceededLinearError,
} from "@linear/sdk";
import {
  BlockerKey,
  type IssueBlocker,
  type IssueBlocking,
  IssueKey,
  type IssueStatusSpan,
  type Team,
  type UpsertIssue,
} from "@watchtower/contract";

// An error that a retry does not fix: the token has no access, Linear rejects the input or has no
// team or status for it, the workspace has no issues left on its plan, or the issue with the id is deleted.
export class LinearLastingError extends Error {}

// createIssue found a deleted issue with the id. Linear keeps a deleted issue and its id, and creates no
// second issue with that id. Only a new id can create the issue.
export class LinearDeletedIdError extends LinearLastingError {}

// A lasting error of the whole workspace, not of one issue: Linear does not know the token, or the workspace
// is over a limit of its plan. A new token or a new plan ends it. readTeam also throws it for a 403.
export class LinearWorkspaceError extends LinearLastingError {}

// The SDK gives AuthenticationLinearError to each 4xx without a GraphQL error, other than 403 and 429.
// A proxy can send such a 4xx, for example a 408, and a retry can fix it. So that class is lasting only
// with a GraphQL error from Linear or a 401. With GraphQL errors, the SDK takes the class from the type of
// the first error, so the GraphQL error is an "authentication error".
const workspaceWide = (err: unknown) =>
  (err instanceof AuthenticationLinearError && (err.errors?.[0] !== undefined || err.status === 401)) ||
  err instanceof UsageLimitExceededLinearError;

const lasting = (err: unknown) =>
  workspaceWide(err) || err instanceof ForbiddenLinearError || err instanceof InvalidInputLinearError;

export type LinearIssue = {
  key: string;
  title: string;
  description: string;
  // The name of the workflow state, for example "Todo".
  status: string;
  team: string;
  branch: string;
  // The updatedAt of the issue in Linear.
  updatedAt: string;
  // archivedAt or trashed is set in Linear.
  archived: boolean;
  // completedAt or canceledAt in Linear, as the sync stores it.
  closedAt: string | null;
};

// An issue after a write: the text that Linear stored, which the drift check of the next publish reads.
export type WrittenIssue = { updatedAt: string; title: string; description: string };

// One page of the issues of the teams, in no fixed order. gone: for each issue on the page that Linear
// deleted or moved out of the teams, its current and previous keys that have a team prefix. Only an
// incremental sync fills it.
export type IssuePage = { issues: UpsertIssue[]; gone: string[]; next: string | null };

export type ListIssuesInput = {
  teams: readonly Team[];
  // Only the issues with this updatedAt or a later one. Null: all the issues of the teams. When it is set,
  // the pages of the teams come first, then the pages of the other teams, for the issues that moved out. A page of
  // the other teams (isMovedCursor) can get a later time than the pages of the teams.
  updatedSince: string | null;
  // The cursor of the page to get. Null: the first page.
  after: string | null;
  // The ID of the Linear project of the teams (resolveProject). Only the issues of the teams in the project; an issue
  // of the teams that left the project is gone, as an issue that left the teams. Null or undefined: the whole teams.
  project?: string | null;
  // When it aborts, the request stops.
  signal?: AbortSignal;
};

// One page of the "blocks" relations to the issues of the teams, in no fixed order.
export type BlockingPage = { blockings: IssueBlocking[]; next: string | null };

export type ListBlockingsInput = {
  // Only the relations that block an issue of these teams.
  teams: readonly Team[];
  // The cursor of the page to get. Null: the first page.
  after: string | null;
  // The ID of the Linear project of the teams: only the relations that block an issue in it. Null or undefined: the
  // whole teams.
  project?: string | null;
  // When it aborts, the request stops.
  signal?: AbortSignal;
};

// The status spans of an issue, oldest first, and its createdAt.
export type IssueSpans = { key: string; createdAt: string; statusSpans: IssueStatusSpan[] };

// The most keys in one listStatusSpans.
export const SPANS_BATCH = 50;

export type ListStatusSpansInput = {
  team: Team;
  // Up to SPANS_BATCH keys of issues of the team.
  keys: readonly string[];
  // When it aborts, the requests stop.
  signal?: AbortSignal;
};

export type CreateIssueInput = {
  // The id of the issue, a UUID v4.
  id: string;
  team: Team;
  title: string;
  description: string;
  // The name of the workflow state of the team, for example "Backlog".
  status: string;
  // The key of the parent issue. Undefined: no parent.
  parent?: string;
  // The ID of the Linear project of the issue (resolveProject). Undefined: no project.
  project?: string;
};

export type UploadInput = {
  issue: string;
  filename: string;
  contentType: string;
  data: Uint8Array<ArrayBuffer>;
  // The title of the attachment on the issue.
  title: string;
};

// append: content is a section to add at the end of the stored content of the document with the id, after an empty
// line. The document keeps its stored title. Else the title and the content replace the old ones.
export type SaveDocumentInput =
  | {
      issue: string;
      title: string;
      content: string;
      // The document to update. It must be a document of the issue. Undefined: a new document.
      id?: string;
      append?: false;
    }
  | { issue: string; content: string; id: string; append: true };

// A comment of an issue. createdAt is an ISO time.
export type LinearComment = { body: string; createdAt: string };

export type LinearPort = {
  // All the issues of the teams (of the project, when the input gives one), in all statuses and archived ones too,
  // but not deleted ones. With updatedSince, also the keys of the deleted issues and of the issues that moved out of
  // the teams: the pages of the other teams come last, with no issues, and give only the gone keys. Linear
  // gives only the issues that the user of the API key can read: an issue that moved to a private team of
  // which the user is not a member, or that Linear purged from the trash, does not come, and its row stays.
  listIssues: (input: ListIssuesInput) => Promise<IssuePage>;
  // The status spans of the issues of the keys, archived ones too: the stateHistory of each issue in Linear. A key
  // whose issue Linear deleted, moved to another team or does not show to the user is not in the result.
  listStatusSpans: (input: ListStatusSpansInput) => Promise<IssueSpans[]>;
  // All the "blocks" relations to the issues of the teams, and of the project when the input gives one. The blocker can
  // be in any team.
  listBlockings: (input: ListBlockingsInput) => Promise<BlockingPage>;
  // The ID of the Linear project with the ref: a project ID (a UUID), the project URL, or its slug ID. The part of the
  // URL after /project/ (the name and the slug ID) is also a ref.
  // Throws when Linear gives no such project, or the project is not a project of the team.
  resolveProject: (team: Team, ref: string) => Promise<string>;
  getIssue: (key: string) => Promise<LinearIssue>;
  // The issues that block the issue now: its "blocks" relations, read from Linear, not from the sync copy.
  // A deleted blocker is left out.
  blockers: (key: string) => Promise<Omit<IssueBlocker, "title">[]>;
  // The sub-issues of the issue, one level, without archived and deleted ones.
  children: (key: string) => Promise<LinearIssue[]>;
  // Moves the issue to the workflow state of its team with this name. Returns the updatedAt of the issue
  // after the move.
  setStatus: (key: string, stateName: string) => Promise<string>;
  comment: (key: string, body: string) => Promise<void>;
  // Each comment of the issue, of all the pages, in no fixed order: its body, and the time that Linear created it.
  comments: (key: string) => Promise<LinearComment[]>;
  // Replaces the description of the issue with this Markdown, and the title when it is given. Returns the
  // issue after the change: its updatedAt, and the title and the description that Linear stored. Linear can
  // store a description that is not the same as the Markdown it got.
  setDescription: (key: string, markdown: string, title?: string) => Promise<WrittenIssue>;
  // Creates the issue in the workflow state of the team with this name. Returns the key of the issue.
  // When Linear has an issue with the id, returns its key and creates no issue.
  // Throws LinearLastingError when a retry does not fix the error, and LinearDeletedIdError when that issue
  // is deleted.
  createIssue: (input: CreateIssueInput) => Promise<string>;
  // Makes each issue of blockers block the issue. A relation that exists stays, and no relation is removed.
  // Returns the updatedAt of the issue after the last new relation.
  setBlockedBy: (key: string, blockers: string[]) => Promise<string>;
  // The key of the issue with the id, also when it is archived. Null when Linear has no issue with the
  // id, or that issue is deleted.
  findIssue: (id: string) => Promise<string | null>;
  // True when the token reads the team with the key. False when Linear has no team with the key, or answers "Entity not
  // found": Linear gives the same answer for a team that the token cannot read. Throws LinearWorkspaceError when Linear
  // refuses the token (also with a 403) or the workspace is over a limit of its plan, LinearLastingError for another
  // lasting error, such as an input error other than "Entity not found", and another error when Linear gives no answer.
  readTeam: (key: Team, signal?: AbortSignal) => Promise<boolean>;
  // Uploads the file to Linear and attaches it to the issue. Returns the asset URL of the file.
  uploadAttachment: (input: UploadInput) => Promise<string>;
  // Creates a document on the issue, or updates the document of the issue with the id. Returns the title that the
  // document has after the save. An append reads the stored content first: a failed read, or a document with no
  // content, throws and writes nothing. When the stored content already ends with the section, the append writes nothing.
  saveDocument: (input: SaveDocumentInput) => Promise<{ id: string; url: string; title: string }>;
};

// One query for each page. The lazy fields of the SDK models would make a request for each issue.
const ISSUES_QUERY = `
  query WatchtowerIssues($filter: IssueFilter!, $after: String) {
    issues(filter: $filter, after: $after, first: 50, orderBy: updatedAt, includeArchived: true) {
      nodes {
        identifier
        previousIdentifiers
        title
        description
        createdAt
        updatedAt
        completedAt
        canceledAt
        trashed
        team { key }
        state { name }
        parent { identifier }
        labels(first: 50) { nodes { name } }
        attachments(first: 50) { nodes { url title } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// The status spans of the issues of a team with the numbers. A query of its own: in ISSUES_QUERY, the spans would take
// the complexity of one request over the limit of Linear (10,000 points: 50 issues with 50 labels and 50 attachments,
// about 6,000, and 50 spans for each of 50 issues, about 5,800 more). This query costs about 5,900.
const SPANS_QUERY = `
  query WatchtowerStatusSpans($filter: IssueFilter!) {
    issues(filter: $filter, first: ${SPANS_BATCH}, includeArchived: true) {
      nodes {
        identifier
        createdAt
        trashed
        stateHistory(first: 50) { nodes { startedAt endedAt state { name } } pageInfo { hasNextPage endCursor } }
      }
    }
  }
`;

// The next page of the spans of an issue that has more than 50.
const MORE_SPANS_QUERY = `
  query WatchtowerMoreStatusSpans($key: String!, $after: String) {
    issue(id: $key) {
      stateHistory(first: 250, after: $after) { nodes { startedAt endedAt state { name } } pageInfo { hasNextPage endCursor } }
    }
  }
`;

type SpanNode = { startedAt: string; endedAt: string | null; state: { name: string } | null };

type SpanConnection = { nodes: SpanNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

type SpansData = {
  issues: { nodes: { identifier: string; createdAt: string; trashed: boolean | null; stateHistory: SpanConnection }[] };
};

type MoreSpansData = { issue: { stateHistory: SpanConnection } | null };

// The spans oldest first, with ISO times. Of two spans with the same startedAt, the span with the earlier endedAt is
// first, and a span with no endedAt is last.
export const toSpans = (nodes: SpanNode[]): IssueStatusSpan[] =>
  nodes
    .map((n) => ({
      status: n.state?.name ?? null,
      startedAt: new Date(n.startedAt).toISOString(),
      endedAt: n.endedAt ? new Date(n.endedAt).toISOString() : null,
    }))
    .sort(
      (a, b) =>
        Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
        (a.endedAt === null ? 1 : 0) - (b.endedAt === null ? 1 : 0) ||
        (a.endedAt && b.endedAt ? Date.parse(a.endedAt) - Date.parse(b.endedAt) : 0),
    );

// The cursor of the next page, or null after the last page. what: the words for the error. A next page with no cursor
// throws, so a read does not stop before the last page.
const nextPage = ({ hasNextPage, endCursor }: { hasNextPage: boolean; endCursor: string | null }, what: string): string | null => {
  if (!hasNextPage) return null;
  if (!endCursor) throw new Error(`Linear sent a next page of ${what} with no cursor.`);
  return endCursor;
};

// The issues of the other teams, for an incremental sync. Linear has no filter for the previous keys, so
// the query gets each issue of the other teams that changed, but only its previous keys.
const MOVED_QUERY = `
  query WatchtowerMovedIssues($filter: IssueFilter!, $after: String) {
    issues(filter: $filter, after: $after, first: 250, orderBy: updatedAt, includeArchived: true) {
      nodes { previousIdentifiers }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// The issues that left the project or the teams, for an incremental sync of a project: as MOVED_QUERY, and the current key
// of each issue, for an issue of the teams that left the project.
const MOVED_PROJECT_QUERY = `
  query WatchtowerMovedProjectIssues($filter: IssueFilter!, $after: String) {
    issues(filter: $filter, after: $after, first: 250, orderBy: updatedAt, includeArchived: true) {
      nodes { identifier previousIdentifiers }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// The prefix of a cursor of MOVED_QUERY. A cursor of ISSUES_QUERY has no such prefix.
const MOVED = "moved:";

// The cursor is of a page of the other teams (MOVED_QUERY).
export const isMovedCursor = (after: string | null): after is string => after?.startsWith(MOVED) ?? false;

// All the relations of the workspace. Linear has no filter for them.
const RELATIONS_QUERY = `
  query WatchtowerRelations($after: String) {
    issueRelations(after: $after, first: 250) {
      nodes {
        type
        issue { identifier completedAt canceledAt trashed state { name } }
        relatedIssue { identifier trashed team { key } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// The relations, as RELATIONS_QUERY, with the project of each blocked issue, for the sync of a project.
const RELATIONS_PROJECT_QUERY = `
  query WatchtowerRelations($after: String) {
    issueRelations(after: $after, first: 250) {
      nodes {
        type
        issue { identifier completedAt canceledAt trashed state { name } }
        relatedIssue { identifier trashed team { key } project { id } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

// The project with the filter, and the keys of its teams.
const PROJECTS_QUERY = `
  query WatchtowerProject($filter: ProjectFilter!) {
    projects(filter: $filter, first: 1, includeArchived: true) {
      nodes { id teams(first: 250) { nodes { key } } }
    }
  }
`;

type ProjectsData = { projects: { nodes: { id: string; teams: { nodes: { key: string }[] } }[] } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RelationNode = {
  type: string;
  // The blocker of a "blocks" relation.
  issue: {
    identifier: string;
    completedAt: string | null;
    canceledAt: string | null;
    trashed: boolean | null;
    state: { name: string } | null;
  } | null;
  // The blocked issue of a "blocks" relation. project: only in RELATIONS_PROJECT_QUERY.
  relatedIssue: { identifier: string; trashed: boolean | null; team: { key: string } | null; project?: { id: string } | null } | null;
};

type RelationsData = {
  issueRelations: { nodes: RelationNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
};

// The relation when the blocker blocks an issue of the teams, and of the project when it is given. A deleted issue has
// no relation. The blocker key can have a digit in the team, for example AB2-3, and the blocked issue has an IssueKey.
export function toBlocking(node: RelationNode, teams: readonly Team[], project?: string | null): IssueBlocking | null {
  const { type, issue: from, relatedIssue: to } = node;
  if (type !== "blocks" || !from || !to || from.trashed || to.trashed) return null;
  if (!teams.some((t) => t === to.team?.key)) return null;
  if (project && to.project?.id !== project) return null;
  if (!BlockerKey.safeParse(from.identifier).success || !IssueKey.safeParse(to.identifier).success) return null;
  return {
    issue: to.identifier,
    blocker: {
      key: from.identifier,
      status: from.state?.name ?? "",
      closedAt: from.completedAt ?? from.canceledAt ?? null,
    },
  };
}

// The issue with the id, and the workflow state of the team with the name.
const CREATE_LOOKUP_QUERY = `
  query WatchtowerCreateLookup($issue: IssueFilter!, $team: TeamFilter!, $state: WorkflowStateFilter!) {
    issues(filter: $issue, first: 1, includeArchived: true) {
      nodes { identifier trashed }
    }
    teams(filter: $team, first: 1) {
      nodes { id states(filter: $state, first: 1) { nodes { id } } }
    }
  }
`;

type CreateLookupData = {
  // Linear archives a deleted issue and sets trashed.
  issues: { nodes: { identifier: string; trashed: boolean | null }[] };
  teams: { nodes: { id: string; states: { nodes: { id: string }[] } }[] };
};

// The issue with the id.
const FIND_QUERY = `
  query WatchtowerFind($issue: IssueFilter!) {
    issues(filter: $issue, first: 1, includeArchived: true) {
      nodes { identifier trashed }
    }
  }
`;

type FindData = { issues: CreateLookupData["issues"] };

// The team with the key.
const TEAM_QUERY = `
  query WatchtowerTeam($team: TeamFilter!) {
    teams(filter: $team, first: 1) {
      nodes { id }
    }
  }
`;

type TeamData = { teams: { nodes: { id: string }[] } };

// True for the "Entity not found" answer of Linear (code INPUT_ERROR) in the cause of an error of request().
// The SDK puts extensions.userPresentableMessage ("Could not find referenced Team.") in the message of each
// GraphQL error, but the message of the LinearError starts with the raw message ("Entity not found: Team").
const entityNotFound = (err: unknown): boolean => {
  const cause = err instanceof Error ? err.cause : undefined;
  return cause instanceof InvalidInputLinearError && /entity not found/i.test(cause.message);
};

// One request. The SDK createIssue gets the created issue with a second, lazy request.
// The updatedAt in the answer goes on the doc of the write. The title and the description in the answer are
// the text that Linear stored: the hash of a write is of this text.
const ISSUE_UPDATE_MUTATION = `
  mutation WatchtowerIssueUpdate($id: String!, $input: IssueUpdateInput!) {
    issueUpdate(id: $id, input: $input) {
      success
      issue { updatedAt title description }
    }
  }
`;

type IssueUpdateData = {
  issueUpdate: { success: boolean; issue: { updatedAt: string; title: string; description: string | null } | null };
};

const ISSUE_CREATE_MUTATION = `
  mutation WatchtowerIssueCreate($input: IssueCreateInput!) {
    issueCreate(input: $input) {
      success
      issue { identifier }
    }
  }
`;

type IssueCreateData = { issueCreate: { success: boolean; issue: { identifier: string } | null } };

// The sub-issues of an issue in one request. The lazy state and team of the SDK models would make
// two requests for each child. Linear leaves archived and trashed sub-issues out, so the drift check counts
// them as children that left the epic.
const CHILDREN_QUERY = `
  query WatchtowerChildren($key: String!) {
    issue(id: $key) {
      children(first: 250) {
        nodes { identifier title description updatedAt archivedAt trashed completedAt canceledAt branchName state { name } team { key } }
        pageInfo { hasNextPage }
      }
    }
  }
`;

// The issue, its state and its team in one request. The lazy state and team of the SDK model would make
// two more requests, with no timeout.
const ISSUE_QUERY = `
  query WatchtowerIssue($key: String!) {
    issue(id: $key) {
      identifier title description branchName updatedAt archivedAt trashed completedAt canceledAt
      state { name }
      team { key }
    }
  }
`;

type IssueData = {
  issue: {
    identifier: string;
    title: string;
    description: string | null;
    branchName: string;
    updatedAt: string;
    archivedAt: string | null;
    trashed: boolean | null;
    completedAt: string | null;
    canceledAt: string | null;
    state: { name: string } | null;
    team: { key: string } | null;
  } | null;
};

const COMMENTS_QUERY = `
  query WatchtowerComments($key: String!, $after: String) {
    issue(id: $key) {
      comments(first: 250, after: $after) {
        nodes { body createdAt }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

type CommentsData = {
  issue: { comments: { nodes: LinearComment[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } | null;
};

type ChildrenData = {
  issue: {
    children: {
      nodes: {
        identifier: string;
        title: string;
        description: string | null;
        updatedAt: string;
        archivedAt: string | null;
        // Linear archives a deleted issue and sets trashed. The check reads trashed too, so it does not
        // depend on archivedAt.
        trashed: boolean | null;
        completedAt: string | null;
        canceledAt: string | null;
        branchName: string;
        state: { name: string } | null;
        team: { key: string } | null;
      }[];
      pageInfo: { hasNextPage: boolean };
    };
  } | null;
};

const FILE_UPLOAD_MUTATION = `
  mutation WatchtowerFileUpload($contentType: String!, $filename: String!, $size: Int!) {
    fileUpload(contentType: $contentType, filename: $filename, size: $size) {
      success
      uploadFile { uploadUrl assetUrl headers { key value } }
    }
  }
`;

type FileUploadData = {
  fileUpload: {
    success: boolean;
    uploadFile: { uploadUrl: string; assetUrl: string; headers: { key: string; value: string }[] } | null;
  };
};

const ATTACHMENT_CREATE_MUTATION = `
  mutation WatchtowerAttachmentCreate($input: AttachmentCreateInput!) {
    attachmentCreate(input: $input) { success }
  }
`;

type AttachmentCreateData = { attachmentCreate: { success: boolean } };

const ISSUE_ID_QUERY = `
  query WatchtowerIssueId($key: String!) {
    issue(id: $key) { id }
  }
`;

type IssueIdData = { issue: { id: string } | null };

// The issue, and the states of its team with the name, in one request.
const ISSUE_STATE_QUERY = `
  query WatchtowerIssueState($key: String!, $name: String!) {
    issue(id: $key) {
      id
      team { key states(filter: { name: { eq: $name } }) { nodes { id } } }
    }
  }
`;

type IssueStateData = {
  issue: { id: string; team: { key: string; states: { nodes: { id: string }[] } } | null } | null;
};

const COMMENT_CREATE_MUTATION = `
  mutation WatchtowerCommentCreate($input: CommentCreateInput!) {
    commentCreate(input: $input) { success }
  }
`;

type CommentCreateData = { commentCreate: { success: boolean } };

// The issues that block the issue: the "blocks" relations of other issues to it. One page for each request.
const BLOCKERS_QUERY = `
  query WatchtowerBlockers($key: String!, $after: String) {
    issue(id: $key) {
      id
      updatedAt
      inverseRelations(first: 250, after: $after) {
        nodes { type issue { identifier completedAt canceledAt trashed state { name } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

type BlockersData = {
  issue: {
    id: string;
    updatedAt: string;
    inverseRelations: {
      nodes: { type: string; issue: NonNullable<RelationNode["issue"]> }[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};

const RELATION_CREATE_MUTATION = `
  mutation WatchtowerRelationCreate($input: IssueRelationCreateInput!) {
    issueRelationCreate(input: $input) { success issueRelation { relatedIssue { updatedAt } } }
  }
`;

type RelationCreateData = {
  issueRelationCreate: { success: boolean; issueRelation: { relatedIssue: { updatedAt: string } } | null };
};

const DOCUMENT_ISSUE_QUERY = `
  query WatchtowerDocumentIssue($id: String!) {
    document(id: $id) { id title url content issue { id } }
  }
`;

// content: the stored markdown of the document. An upload in it has its stored URL, not a signed URL.
type DocumentIssueData = {
  document: { id: string; title: string; url: string; content: string | null; issue: { id: string } | null } | null;
};

const DOCUMENT_CREATE_MUTATION = `
  mutation WatchtowerDocumentCreate($input: DocumentCreateInput!) {
    documentCreate(input: $input) { success document { id url } }
  }
`;

const DOCUMENT_UPDATE_MUTATION = `
  mutation WatchtowerDocumentUpdate($id: String!, $input: DocumentUpdateInput!) {
    documentUpdate(id: $id, input: $input) { success document { id url } }
  }
`;

type DocumentPayload = { success: boolean; document: { id: string; url: string } | null };

type IssueNode = {
  identifier: string;
  previousIdentifiers: string[];
  title: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  canceledAt: string | null;
  // Linear archives a deleted issue and sets trashed.
  trashed: boolean | null;
  team: { key: string };
  state: { name: string } | null;
  parent: { identifier: string } | null;
  labels: { nodes: { name: string }[] };
  attachments: { nodes: { url: string; title: string }[] };
};

type PageInfo = { hasNextPage: boolean; endCursor: string | null };

type IssuesData = { issues: { nodes: IssueNode[]; pageInfo: PageInfo } };

// identifier: only in MOVED_PROJECT_QUERY.
type MovedData = { issues: { nodes: { identifier?: string; previousIdentifiers: string[] }[]; pageInfo: PageInfo } };

const GITHUB_PR = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;

// The keys that have the prefix of one of the teams. A key of another team was never stored by the sync of the teams.
const keysOf = (keys: string[], teams: readonly Team[]) =>
  keys.filter((key) => teams.some((t) => key.startsWith(`${t}-`)) && isIssueKey(key));

// The API rejects a chunk with a key that is not an IssueKey.
const isIssueKey = (key: string) => IssueKey.safeParse(key).success;

// The issue of the sync of the teams. previousKeys: each previous key that is an IssueKey, also of another team, so that
// the API ends the open watch of the old key (ADR 0033). movedIn: the issue has a previous key of a team outside the
// sync.
export function toIssue(node: IssueNode, teams: readonly Team[]): UpsertIssue {
  const parent = node.parent?.identifier ?? null;
  return {
    key: node.identifier,
    previousKeys: node.previousIdentifiers.filter(isIssueKey),
    movedIn: node.previousIdentifiers.some((k) => !teams.some((t) => k.startsWith(`${t}-`))),
    team: node.team.key as Team,
    title: node.title,
    status: node.state?.name ?? "",
    // A parent that is not an IssueKey is not stored.
    parent: parent && isIssueKey(parent) ? parent : null,
    labels: node.labels.nodes.map((l) => l.name),
    description: node.description ?? "",
    prs: node.attachments.nodes.filter((a) => GITHUB_PR.test(a.url)).map((a) => ({ url: a.url, title: a.title })),
    closedAt: node.completedAt ?? node.canceledAt ?? null,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

// linear_team and linear_project of the settings of a team. A null linearTeam is the Linear team whose key is the team key.
export type LinearScope = { linearTeam: Team | null; linearProject: string | null };

// The port with each new issue of the team in its Linear team and its Linear project: createIssue reads scope, the
// settings of the team, at each call. An input of the team names the Watch Tower team (an extraction, the test issue)
// or its Linear team (a child of an epic that Linear gives). It goes to the Linear team, and to the project that
// resolveProject gives for the ref of linear_project, when the input has no project. An issue of another team goes as
// it is.
export function ofTeam(linear: LinearPort, team: Team, scope: () => LinearScope): LinearPort {
  return {
    ...linear,
    async createIssue(input) {
      const { linearTeam, linearProject: ref } = scope();
      const target = linearTeam ?? team;
      if (input.team !== team && input.team !== target) return linear.createIssue(input);
      const project = input.project ?? (ref ? await linear.resolveProject(target, ref) : undefined);
      return linear.createIssue({ ...input, team: target, ...(project ? { project } : {}) });
    },
  };
}

// timeout: the most milliseconds for one request of request(), and for the upload of one file.
export function createLinear(apiKey: string, { timeout = 60_000 }: { timeout?: number } = {}): LinearPort {
  const sdk = new LinearClient({ apiKey });

  // One GraphQL request that stops after the timeout or when the signal aborts. what: the words
  // for the error, for example "list the issues".
  async function request<T>(query: string, variables: Record<string, unknown>, what: string, signal?: AbortSignal) {
    const timeoutSignal = AbortSignal.timeout(timeout);
    // The SDK has no signal for one request. A client for each request gets the signal.
    const client = new LinearGraphQLClient(sdk.options.apiUrl, {
      headers: sdk.options.headers,
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
    try {
      return (await client.rawRequest<T, Record<string, unknown>>(query, variables)).data;
    } catch (err) {
      const text = `Linear could not ${what}: ${err instanceof Error ? err.message : err}`;
      if (workspaceWide(err)) throw new LinearWorkspaceError(text, { cause: err });
      throw lasting(err) ? new LinearLastingError(text, { cause: err }) : new Error(text, { cause: err });
    }
  }

  // After a timeout or a failed connection, Linear can have saved the item, and a second call saves it again. The
  // error that is not lasting gets the note, which tells the agent what to read first.
  function unsure(note: string) {
    return (err: unknown): never => {
      if (err instanceof LinearLastingError) throw err;
      throw new Error(`${err instanceof Error ? err.message : err} ${note}`);
    };
  }

  // Changes the issue, and returns the issue after the change. what: the words for the error.
  async function updateIssue(id: string, input: Record<string, unknown>, what: string): Promise<WrittenIssue> {
    const res = await request<IssueUpdateData>(ISSUE_UPDATE_MUTATION, { id, input }, what);
    const updated = res?.issueUpdate.success ? res.issueUpdate.issue : null;
    if (!updated) throw new Error(`Linear did not ${what}.`);
    return {
      updatedAt: new Date(updated.updatedAt).toISOString(),
      title: updated.title,
      description: updated.description ?? "",
    };
  }

  return {
    async listIssues({ teams, updatedSince, after, project, signal }) {
      const since = updatedSince ? { updatedAt: { gte: updatedSince } } : {};
      if (updatedSince && isMovedCursor(after) && project) {
        // An issue that left the teams, or an issue of the teams that left the project: its current key and its
        // previous keys of the teams are gone.
        const filter = {
          or: [{ team: { key: { nin: teams } } }, { project: { null: true } }, { project: { id: { neq: project } } }],
          ...since,
        };
        const variables = { filter, after: after.slice(MOVED.length) || null };
        const data = await request<MovedData>(MOVED_PROJECT_QUERY, variables, "list the issues out of the project", signal);
        if (!data) throw new Error("Linear sent no issues.");
        const { nodes, pageInfo } = data.issues;
        const gone = nodes.flatMap((n) => keysOf([...(n.identifier ? [n.identifier] : []), ...n.previousIdentifiers], teams));
        const next = nextPage(pageInfo, "the issues out of the project");
        return { issues: [], gone, next: next ? MOVED + next : null };
      }
      if (updatedSince && isMovedCursor(after)) {
        // An issue of another team that has a previous key of the teams moved out of the teams.
        const filter = { team: { key: { nin: teams } }, ...since };
        const variables = { filter, after: after.slice(MOVED.length) || null };
        const data = await request<MovedData>(MOVED_QUERY, variables, "list the issues of the other teams", signal);
        if (!data) throw new Error("Linear sent no issues.");
        const { nodes, pageInfo } = data.issues;
        const gone = nodes.flatMap((n) => keysOf(n.previousIdentifiers, teams));
        const next = nextPage(pageInfo, "the issues of the other teams");
        return { issues: [], gone, next: next ? MOVED + next : null };
      }
      const filter = { team: { key: { in: teams } }, ...(project ? { project: { id: { eq: project } } } : {}), ...since };
      const data = await request<IssuesData>(ISSUES_QUERY, { filter, after }, "list the issues", signal);
      if (!data) throw new Error("Linear sent no issues.");
      const { nodes, pageInfo } = data.issues;
      const issues = nodes.filter((n) => !n.trashed).map((n) => toIssue(n, teams));
      // A deleted issue of the teams (of the project) gives its key and its previous keys of the teams. The first sync
      // gives no gone keys: no row was stored before it.
      const deleted = updatedSince ? nodes.filter((n) => n.trashed) : [];
      const gone = deleted.flatMap((n) => keysOf([n.identifier, ...n.previousIdentifiers], teams));
      // After the last page of the teams, an incremental sync goes on to the pages of the other teams.
      const next = nextPage(pageInfo, "the issues") ?? (updatedSince ? MOVED : null);
      return { issues, gone, next };
    },

    async listStatusSpans({ team, keys, signal }) {
      if (keys.length > SPANS_BATCH) throw new Error(`listStatusSpans takes at most ${SPANS_BATCH} keys.`);
      const numbers = keys.filter((k) => k.startsWith(`${team}-`)).map((k) => Number(k.slice(team.length + 1)));
      if (!numbers.length) return [];
      const filter = { team: { key: { eq: team } }, number: { in: numbers } };
      const data = await request<SpansData>(SPANS_QUERY, { filter }, "list the status spans", signal);
      if (!data) throw new Error("Linear sent no status spans.");
      const found: IssueSpans[] = [];
      for (const node of data.issues.nodes) {
        if (node.trashed || !keys.includes(node.identifier)) continue;
        const nodes = [...node.stateHistory.nodes];
        const key = node.identifier;
        let after = nextPage(node.stateHistory.pageInfo, `the status spans of ${key}`);
        while (after) {
          const more = await request<MoreSpansData>(MORE_SPANS_QUERY, { key, after }, `list the status spans of ${key}`, signal);
          if (!more?.issue) throw new Error(`Linear sent no issue ${key}.`);
          nodes.push(...more.issue.stateHistory.nodes);
          after = nextPage(more.issue.stateHistory.pageInfo, `the status spans of ${key}`);
        }
        found.push({ key: node.identifier, createdAt: node.createdAt, statusSpans: toSpans(nodes) });
      }
      return found;
    },

    async listBlockings({ teams, after, project, signal }) {
      const query = project ? RELATIONS_PROJECT_QUERY : RELATIONS_QUERY;
      const data = await request<RelationsData>(query, { after }, "list the relations", signal);
      if (!data) throw new Error("Linear sent no relations.");
      const { nodes, pageInfo } = data.issueRelations;
      const blockings = nodes.flatMap((n) => toBlocking(n, teams, project) ?? []);
      return { blockings, next: nextPage(pageInfo, "the relations") };
    },

    async resolveProject(team, ref) {
      // A project URL, for example https://linear.app/ws/project/nest-scout-5dbb4cfb2f03/overview, has the name and the
      // slug ID in the part after /project/. A slug ID has no "-".
      const part = /\/project\/([^/?#]+)/.exec(ref)?.[1] ?? ref;
      const filter = UUID.test(part) ? { id: { eq: part } } : { slugId: { eq: part.slice(part.lastIndexOf("-") + 1) } };
      const data = await request<ProjectsData>(PROJECTS_QUERY, { filter }, `get the project ${ref}`);
      const found = data?.projects.nodes[0];
      if (!found || !found.teams.nodes.some((t) => t.key === team)) throw new Error(`Linear has no project ${ref} in team ${team}.`);
      return found.id;
    },

    async getIssue(key) {
      const found = (await request<IssueData>(ISSUE_QUERY, { key }, `get ${key}`))?.issue;
      if (!found) throw new Error(`Linear sent no issue ${key}.`);
      const closedAt = found.completedAt ?? found.canceledAt;
      return {
        key: found.identifier,
        title: found.title,
        description: found.description ?? "",
        status: found.state?.name ?? "",
        team: found.team?.key ?? "",
        branch: found.branchName,
        updatedAt: new Date(found.updatedAt).toISOString(),
        archived: Boolean(found.archivedAt || found.trashed),
        closedAt: closedAt ? new Date(closedAt).toISOString() : null,
      };
    },

    async children(key) {
      const data = await request<ChildrenData>(CHILDREN_QUERY, { key }, `get the sub-issues of ${key}`);
      if (!data?.issue) throw new Error(`Linear sent no issue ${key}.`);
      if (data.issue.children.pageInfo.hasNextPage) throw new Error(`${key} has more than 250 sub-issues.`);
      return data.issue.children.nodes.map((n) => ({
        key: n.identifier,
        title: n.title,
        description: n.description ?? "",
        status: n.state?.name ?? "",
        team: n.team?.key ?? "",
        branch: n.branchName,
        updatedAt: new Date(n.updatedAt).toISOString(),
        archived: Boolean(n.archivedAt || n.trashed),
        closedAt: n.completedAt ?? n.canceledAt ?? null,
      }));
    },

    async setStatus(key, stateName) {
      const found = (await request<IssueStateData>(ISSUE_STATE_QUERY, { key, name: stateName }, `get ${key}`))?.issue;
      if (!found) throw new Error(`Linear sent no issue ${key}.`);
      const team = found.team;
      if (!team) throw new Error(`Linear issue ${key} has no team.`);
      const state = team.states.nodes[0];
      if (!state) throw new Error(`Linear team ${team.key} has no status "${stateName}".`);
      return (await updateIssue(found.id, { stateId: state.id }, `move ${key} to ${stateName}`)).updatedAt;
    },

    async comment(key, body) {
      const found = (await request<IssueIdData>(ISSUE_ID_QUERY, { key }, `get ${key}`))?.issue;
      if (!found) throw new Error(`Linear sent no issue ${key}.`);
      const input = { issueId: found.id, body };
      const res = await request<CommentCreateData>(COMMENT_CREATE_MUTATION, { input }, `add the comment to ${key}`).catch(
        unsure(`Linear may have added the comment: read the comments of ${key} before you add it again.`),
      );
      if (!res?.commentCreate.success) throw new Error(`Linear did not add the comment to ${key}.`);
    },

    async comments(key) {
      const comments: LinearComment[] = [];
      let after: string | null = null;
      do {
        const data: CommentsData | undefined = await request<CommentsData>(COMMENTS_QUERY, { key, after }, `get the comments of ${key}`);
        if (!data?.issue) throw new Error(`Linear sent no issue ${key}.`);
        const page: CommentsData["issue"] & {} = data.issue;
        comments.push(...page.comments.nodes.map(({ body, createdAt }) => ({ body, createdAt })));
        after = nextPage(page.comments.pageInfo, `the comments of ${key}`);
      } while (after);
      return comments;
    },

    async setDescription(key, markdown, title) {
      const found = (await request<IssueIdData>(ISSUE_ID_QUERY, { key }, `get ${key}`))?.issue;
      if (!found) throw new Error(`Linear sent no issue ${key}.`);
      const input = { description: markdown, ...(title !== undefined ? { title } : {}) };
      return updateIssue(found.id, input, `change the description of ${key}`);
    },

    async createIssue({ id, team: teamKey, title, description, status, parent, project }) {
      // A retry after Linear created the issue finds it here. A failed lookup throws, so that no
      // second issue is created.
      const found = await request<CreateLookupData>(
        CREATE_LOOKUP_QUERY,
        { issue: { id: { eq: id } }, team: { key: { eq: teamKey } }, state: { name: { eq: status } } },
        `look up the issue "${title}"`,
      );
      if (!found) throw new Error(`Linear sent no answer for the issue "${title}".`);
      const existing = found.issues.nodes[0];
      // The lookup gets archived issues too, so it can find a deleted one. Linear does not create a
      // second issue with the id. The filing then fails: the user can drop the extraction.
      if (existing?.trashed) {
        throw new LinearDeletedIdError(
          `Linear could not create the issue "${title}": ${existing.identifier} has this id and is deleted.`,
        );
      }
      if (existing) return existing.identifier;
      const team = found.teams.nodes[0];
      if (!team) throw new LinearLastingError(`Linear has no team ${teamKey}.`);
      const state = team.states.nodes[0];
      if (!state) throw new LinearLastingError(`Linear team ${teamKey} has no status "${status}".`);
      let parentId: string | undefined;
      if (parent) {
        parentId = (await request<IssueIdData>(ISSUE_ID_QUERY, { key: parent }, `get ${parent}`))?.issue?.id;
        if (!parentId) throw new Error(`Linear sent no issue ${parent}.`);
      }
      const input = {
        id,
        teamId: team.id,
        title,
        description,
        stateId: state.id,
        ...(parentId ? { parentId } : {}),
        ...(project ? { projectId: project } : {}),
      };
      const res = await request<IssueCreateData>(ISSUE_CREATE_MUTATION, { input }, `create the issue "${title}"`);
      const created = res?.issueCreate.success ? res.issueCreate.issue : null;
      if (!created) throw new Error(`Linear did not create the issue "${title}" in ${teamKey}.`);
      return created.identifier;
    },

    async blockers(key) {
      const found: Omit<IssueBlocker, "title">[] = [];
      let after: string | null = null;
      do {
        const data: BlockersData | undefined = await request<BlockersData>(
          BLOCKERS_QUERY,
          { key, after },
          `get the blockers of ${key}`,
        );
        if (!data?.issue) throw new Error(`Linear sent no issue ${key}.`);
        for (const { type, issue: from } of data.issue.inverseRelations.nodes) {
          if (type !== "blocks" || from.trashed || !BlockerKey.safeParse(from.identifier).success) continue;
          found.push({ key: from.identifier, status: from.state?.name ?? "", closedAt: from.completedAt ?? from.canceledAt ?? null });
        }
        after = nextPage(data.issue.inverseRelations.pageInfo, `the blockers of ${key}`);
      } while (after);
      return found;
    },

    async setBlockedBy(key, blockers) {
      // All the pages: a relation on a later page must not get a second relation.
      const have = new Set<string>();
      const page = async (after: string | null): Promise<NonNullable<BlockersData["issue"]>> => {
        const data = await request<BlockersData>(BLOCKERS_QUERY, { key, after }, `get the blockers of ${key}`);
        if (!data?.issue) throw new Error(`Linear sent no issue ${key}.`);
        for (const r of data.issue.inverseRelations.nodes) if (r.type === "blocks") have.add(r.issue.identifier);
        return data.issue;
      };
      let blocked = await page(null);
      let after = nextPage(blocked.inverseRelations.pageInfo, `the blockers of ${key}`);
      while (after) {
        blocked = await page(after);
        after = nextPage(blocked.inverseRelations.pageInfo, `the blockers of ${key}`);
      }
      let updatedAt = blocked.updatedAt;
      for (const blocker of blockers.filter((b) => !have.has(b))) {
        const from = (await request<IssueIdData>(ISSUE_ID_QUERY, { key: blocker }, `get ${blocker}`))?.issue;
        if (!from) throw new Error(`Linear sent no issue ${blocker}.`);
        const input = { issueId: from.id, relatedIssueId: blocked.id, type: "blocks" };
        const res = await request<RelationCreateData>(
          RELATION_CREATE_MUTATION,
          { input },
          `make ${blocker} block ${key}`,
        );
        if (!res?.issueRelationCreate.success) throw new Error(`Linear did not make ${blocker} block ${key}.`);
        updatedAt = res.issueRelationCreate.issueRelation?.relatedIssue.updatedAt ?? updatedAt;
      }
      return new Date(updatedAt).toISOString();
    },

    async findIssue(id) {
      const data = await request<FindData>(FIND_QUERY, { issue: { id: { eq: id } } }, `look up the issue ${id}`);
      if (!data) throw new Error(`Linear sent no answer for the issue ${id}.`);
      const found = data.issues.nodes[0];
      return found && !found.trashed ? found.identifier : null;
    },

    async readTeam(key, signal) {
      try {
        const data = await request<TeamData>(TEAM_QUERY, { team: { key: { eq: key } } }, `read the team ${key}`, signal);
        if (!data) throw new Error(`Linear sent no answer for the team ${key}.`);
        return data.teams.nodes.length > 0;
      } catch (err) {
        if (!(err instanceof LinearWorkspaceError) && entityNotFound(err)) return false;
        // A 403 (ForbiddenLinearError) is a refused token for the check of the team. Only readTeam maps it: for the
        // other calls of the port, a 403 stays a LinearLastingError of the one call.
        if (err instanceof LinearLastingError && err.cause instanceof ForbiddenLinearError)
          throw new LinearWorkspaceError(err.message, { cause: err.cause });
        throw err;
      }
    },

    // The three steps of a direct upload: ask Linear for a signed URL, PUT the bytes with its headers,
    // then attach the asset URL to the issue.
    async uploadAttachment({ issue: key, filename, contentType, data, title }) {
      const vars = { contentType, filename, size: data.byteLength };
      const prepared = await request<FileUploadData>(FILE_UPLOAD_MUTATION, vars, `prepare the upload of ${filename}`);
      const file = prepared?.fileUpload.success ? prepared.fileUpload.uploadFile : null;
      if (!file) throw new Error(`Linear did not prepare the upload of ${filename}.`);
      const headers = new Headers(file.headers.map((h) => [h.key, h.value] as [string, string]));
      headers.set("Content-Type", contentType);
      const put = await fetch(file.uploadUrl, {
        method: "PUT",
        headers,
        body: data,
        signal: AbortSignal.timeout(timeout),
      });
      if (!put.ok) throw new Error(`Linear could not store ${filename}: HTTP ${put.status}.`);
      const input = { issueId: key, url: file.assetUrl, title };
      const res = await request<AttachmentCreateData>(ATTACHMENT_CREATE_MUTATION, { input }, `attach ${filename} to ${key}`).catch(
        unsure(`Linear may have attached ${filename}: read the attachments of ${key} before you attach it again.`),
      );
      if (!res?.attachmentCreate.success) throw new Error(`Linear did not attach ${filename} to ${key}.`);
      return file.assetUrl;
    },

    async saveDocument(save) {
      const { issue: key, content, id } = save;
      let title = save.append ? "" : save.title;
      const found = (await request<IssueIdData>(ISSUE_ID_QUERY, { key }, `get ${key}`))?.issue;
      if (!found) throw new Error(`Linear sent no issue ${key}.`);
      let saved: DocumentPayload | undefined;
      if (id) {
        // The agent gives the id. Only a document of the issue of the run changes.
        const doc = await request<DocumentIssueData>(DOCUMENT_ISSUE_QUERY, { id }, `get the document ${id}`);
        if (!doc?.document) throw new Error(`Linear has no document ${id}.`);
        if (doc.document.issue?.id !== found.id) throw new Error(`The document ${id} is not a document of ${key}.`);
        let text = content;
        if (save.append) {
          // The section goes after the stored content, as Linear stores it. With no stored content, nothing is written:
          // a write of the section only would delete the content.
          const stored = doc.document.content;
          if (!stored) throw new Error(`Linear sent no content of the document ${id}, so the runner did not add the section. Nothing is written.`);
          title = doc.document.title;
          // An update that timed out can be saved in Linear, and the agent then sends the same section again. When the
          // stored content already ends with the section after an empty line, nothing is written. The check ignores
          // whitespace at the end of the stored content and of the section, because Linear can change it.
          if (stored.trimEnd().endsWith(`\n\n${content.trimEnd()}`)) {
            return { id: doc.document.id, url: doc.document.url, title };
          }
          text = `${stored}\n\n${content}`;
        }
        const input = { title, content: text };
        const update = request<{ documentUpdate: DocumentPayload }>(
          DOCUMENT_UPDATE_MUTATION,
          { id, input },
          `update the document ${id}`,
        );
        const res = save.append
          ? await update.catch(
              unsure(`Linear may have added the section: send the same append again, and the runner adds it only once.`),
            )
          : await update;
        saved = res?.documentUpdate;
      } else {
        const input = { title, content, issueId: found.id };
        const res = await request<{ documentCreate: DocumentPayload }>(
          DOCUMENT_CREATE_MUTATION,
          { input },
          `create the document "${title}" on ${key}`,
        ).catch(
          unsure(
            `Linear may have created the document: read the documents of ${key}, and give the id of the document to change it.`,
          ),
        );
        saved = res?.documentCreate;
      }
      const doc = saved?.success ? saved.document : null;
      if (!doc) throw new Error(`Linear did not save the document "${title}" on ${key}.`);
      return { id: doc.id, url: doc.url, title };
    },
  };
}
