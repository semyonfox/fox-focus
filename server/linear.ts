import { isDateKey } from '../src/calendar-time.ts';

export const LINEAR_API_URL = 'https://api.linear.app/graphql';
const MAX_PAGES = 50;

export type LinearClient = { token: string; fetch: typeof fetch; signal?: AbortSignal };
export type LinearFailure = 'unauthorized' | 'rate-limited' | 'network-error' | 'remote-error' | 'invalid-response';
export type LinearResult<T> = { ok: true; value: T } | { ok: false; failure: LinearFailure };

export type LinearIssue = {
  id: string;
  identifier: string;
  title: string;
  description: string;
  // Linear counts 1 as urgent and 4 as low, 0 means no priority
  priority: 0 | 1 | 2 | 3 | 4;
  dueOn: string | null;
  url: string;
  updatedAt: string;
  stateName: string;
  stateType: string;
  teamId: string;
  teamName: string;
  projectId: string | null;
  projectName: string | null;
  cycleName: string | null;
  labels: string[];
};

export type LinearSnapshot = { viewerId: string; issues: LinearIssue[] };

// completed and canceled issues stay in Linear. Everything else assigned to the viewer is imported
const ASSIGNED_ISSUES = `query AssignedIssues($after: String) {
  viewer {
    id
    assignedIssues(first: 100, after: $after, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
      nodes {
        id identifier title description priority dueDate url updatedAt
        state { name type }
        team { id name }
        project { id name }
        cycle { number name }
        labels { nodes { name } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function parseLinearIssue(value: unknown): LinearIssue | null {
  if (!isRecord(value) || !isRecord(value.state) || !isRecord(value.team)) return null;
  const id = text(value.id);
  const identifier = text(value.identifier);
  const title = typeof value.title === 'string' ? value.title : null;
  const url = text(value.url);
  const updatedAt = text(value.updatedAt);
  const stateName = text(value.state.name);
  const stateType = text(value.state.type);
  const teamId = text(value.team.id);
  const teamName = text(value.team.name);
  const priority = value.priority;
  if (!id || !identifier || title === null || !url?.startsWith('https://linear.app/') || !updatedAt ||
    !stateName || !stateType || !teamId || !teamName ||
    (priority !== 0 && priority !== 1 && priority !== 2 && priority !== 3 && priority !== 4)) return null;
  const dueOn = value.dueDate === null || value.dueDate === undefined ? null : isDateKey(value.dueDate) ? value.dueDate : undefined;
  if (dueOn === undefined) return null;
  const project = isRecord(value.project) ? value.project : null;
  const cycle = isRecord(value.cycle) ? value.cycle : null;
  const labelNodes = isRecord(value.labels) && Array.isArray(value.labels.nodes) ? value.labels.nodes : [];
  const labels = labelNodes.flatMap(label => isRecord(label) && typeof label.name === 'string' ? [label.name] : []);
  return {
    id, identifier, title, url, updatedAt, stateName, stateType, teamId, teamName, priority, dueOn, labels,
    description: typeof value.description === 'string' ? value.description : '',
    projectId: project ? text(project.id) : null,
    projectName: project ? text(project.name) : null,
    cycleName: cycle ? text(cycle.name) ?? (typeof cycle.number === 'number' ? `Cycle ${cycle.number}` : null) : null,
  };
}

function failureFor(status: number): LinearFailure {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 429) return 'rate-limited';
  return 'remote-error';
}

// GraphQL reads go over POST. Only query documents are ever sent, which linear.test.ts checks
async function query(client: LinearClient, document: string, variables: Record<string, unknown>): Promise<LinearResult<unknown>> {
  let response: Response;
  try {
    response = await client.fetch(LINEAR_API_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: client.token },
      body: JSON.stringify({ query: document, variables }),
      redirect: 'error',
      ...(client.signal ? { signal: client.signal } : {}),
    });
  } catch {
    return { ok: false, failure: 'network-error' };
  }
  let body: unknown;
  try { body = await response.json(); } catch { return { ok: false, failure: response.ok ? 'invalid-response' : failureFor(response.status) }; }
  if (!response.ok) return { ok: false, failure: failureFor(response.status) };
  if (isRecord(body) && Array.isArray(body.errors) && body.errors.length) {
    const authentication = body.errors.some(error => isRecord(error) && isRecord(error.extensions) &&
      (error.extensions.code === 'AUTHENTICATION_ERROR' || error.extensions.type === 'authentication error'));
    return { ok: false, failure: authentication ? 'unauthorized' : 'remote-error' };
  }
  return isRecord(body) && isRecord(body.data) ? { ok: true, value: body.data } : { ok: false, failure: 'invalid-response' };
}

// a snapshot is only usable when every page arrived, so one bad issue fails the whole read
export async function readLinearSnapshot(client: LinearClient): Promise<LinearResult<LinearSnapshot>> {
  const issues: LinearIssue[] = [];
  let viewerId: string | null = null;
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await query(client, ASSIGNED_ISSUES, { after });
    if (!result.ok) return result;
    const viewer = isRecord(result.value) ? result.value.viewer : null;
    if (!isRecord(viewer) || !text(viewer.id) || !isRecord(viewer.assignedIssues)) return { ok: false, failure: 'invalid-response' };
    viewerId ??= text(viewer.id);
    const { nodes, pageInfo } = viewer.assignedIssues;
    if (!Array.isArray(nodes) || !isRecord(pageInfo)) return { ok: false, failure: 'invalid-response' };
    for (const node of nodes) {
      const issue = parseLinearIssue(node);
      if (!issue) return { ok: false, failure: 'invalid-response' };
      issues.push(issue);
    }
    if (pageInfo.hasNextPage !== true) return viewerId ? { ok: true, value: { viewerId, issues } } : { ok: false, failure: 'invalid-response' };
    const next = text(pageInfo.endCursor);
    if (!next || next === after) return { ok: false, failure: 'invalid-response' };
    after = next;
  }
  return { ok: false, failure: 'invalid-response' };
}

export async function verifyLinearToken(client: LinearClient): Promise<LinearResult<string>> {
  const result = await query(client, 'query Viewer { viewer { id } }', {});
  if (!result.ok) return result;
  const viewer = isRecord(result.value) ? result.value.viewer : null;
  const id = isRecord(viewer) ? text(viewer.id) : null;
  return id ? { ok: true, value: id } : { ok: false, failure: 'invalid-response' };
}
