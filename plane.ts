#!/usr/bin/env bun

import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { htmlToText, markdownToHtml, stripControls } from "./format.ts";
import { env, escapeHtml } from "./shared.ts";
import type { JsonValue, JsonObject } from "./shared.ts";

type Project = {
  id?: string;
  identifier?: string;
  name?: string;
  is_member?: boolean;
};

type State = {
  id?: string;
  name?: string;
  group?: string;
};

type User = {
  id?: string;
};

type Label = {
  id?: string;
  name?: string;
};

type Member = {
  id?: string;
  display_name?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  member?: Member;
};

type Issue = {
  id?: string;
  sequence_id?: string | number;
  project__identifier?: string;
  project_identifier?: string;
  project?: string;
  name?: string;
  state?: string | State;
  priority?: string;
  sort_order?: number;
  assignees?: User[];
  labels?: Label[];
};

// Single-issue endpoint with state, assignees and labels expanded.
type IssueDetail = Omit<Issue, "assignees"> & {
  assignees?: Member[];
  description_html?: string;
  start_date?: string | null;
  target_date?: string | null;
  created_at?: string;
  updated_at?: string;
};

type IssueComment = {
  id?: string;
  comment_html?: string;
  created_at?: string;
  actor?: string;
};

// One field change. State, label and assignee values are names; description values are whole HTML bodies.
type IssueActivity = {
  verb?: string;
  field?: string | null;
  old_value?: string | null;
  new_value?: string | null;
  comment?: string;
  created_at?: string;
  actor?: string;
};

type IssueFilter = {
  stateIds?: string[];
  labelIds?: string[];
  assigneeIds?: string[];
  open?: boolean;
};

type PickedIssue = {
  id: string;
  label: string;
};

type ResolvedIssue = PickedIssue & { projectId: string };

type UploadData = {
  url?: string;
  fields?: Record<string, string>;
};

type AttachmentResponse = {
  upload_data?: UploadData;
  asset_id?: string;
  attachment?: JsonObject;
};

type Attachment = {
  id?: string;
  attributes?: { name?: string; size?: number; type?: string };
};

type PlaneList<T> = {
  count?: number;
  total_count?: number;
  total_results?: number;
  results?: T[];
  issues?: T[];
  next_page_results?: boolean;
  next_cursor?: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEY_RE = /^([a-z0-9]+)-(\d+)$/i;
const PRIORITIES = new Set(["urgent", "high", "medium", "low", "none"]);
// Flags allowed on every command.
const GLOBAL_FLAGS = new Set(["json", "yes", "help"]);
// Per-command allowed flags and positional arity; anything outside these is an error, not a silent no-op.
type CommandSpec = {
  flags?: string[];
  minArgs?: number;
  maxArgs?: number;
  joinsPositionals?: boolean;
};

const COMMANDS: Record<string, CommandSpec> = {
  me: {},
  projects: { flags: ["per-page", "cursor"], maxArgs: 0 },
  members: { flags: ["per-page", "cursor"], maxArgs: 1 },
  states: { flags: ["project"], maxArgs: 0 },
  "issues list": { flags: ["project", "per-page", "cursor", "state", "label", "assignee", "open", "all"], maxArgs: 0 },
  "issues mine": { flags: ["project", "assignee"], maxArgs: 0 },
  "issues search": { flags: ["project", "limit"], minArgs: 1, joinsPositionals: true },
  "issues get": { flags: ["project"], minArgs: 1, maxArgs: 1 },
  "issues create": { flags: ["project", "name", "description", "description-file", "priority", "state", "assignee", "label", "start-date", "target-date"], maxArgs: 0 },
  "issues update": { flags: ["project", "name", "description", "description-file", "priority", "state", "assignee", "label", "start-date", "target-date"], minArgs: 1 },
  "issues state": { flags: ["project"], minArgs: 2 },
  "issues comment": { flags: ["project", "file"], minArgs: 1, maxArgs: 2 },
  "issues comments": { flags: ["project"], minArgs: 1, maxArgs: 1 },
  "issues history": { flags: ["project"], minArgs: 1, maxArgs: 1 },
  "issues attach": { flags: ["project", "type"], minArgs: 2, maxArgs: 2 },
  "issues attachments": { flags: ["project", "download"], minArgs: 1, maxArgs: 1 },
  "issues delete": { flags: ["project"], minArgs: 1, maxArgs: 1 },
  "issues key": { minArgs: 1, maxArgs: 1 },
  "issues advanced-search": { flags: ["json-body"], maxArgs: 0 },
};

const FLAG_OPTIONS = {
  json: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
  project: { type: "string" },
  "per-page": { type: "string" },
  cursor: { type: "string" },
  limit: { type: "string" },
  name: { type: "string" },
  description: { type: "string" },
  "description-file": { type: "string" },
  priority: { type: "string" },
  state: { type: "string" },
  assignee: { type: "string", multiple: true },
  label: { type: "string", multiple: true },
  "start-date": { type: "string" },
  "target-date": { type: "string" },
  "json-body": { type: "string" },
  type: { type: "string" },
  download: { type: "string" },
  file: { type: "string" },
  open: { type: "boolean" },
  all: { type: "boolean" },
} as const;

type ParsedCliArgs = {
  values: Record<string, string | boolean | string[] | undefined>;
  positionals: string[];
};

class CliError extends Error {
  // 2 usage, 3 not-found/ambiguous, 4 auth/config; callers pass 1 for other known failures.
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

let ASSUME_YES = false;

async function confirm(message: string): Promise<boolean> {
  if (ASSUME_YES) return true;
  if (!process.stdin.isTTY) {
    throw new CliError(`Refusing destructive op in non-interactive mode. Pass --yes to skip the prompt.\nWould have asked: ${message}`);
  }
  // One line only: a ticket name must not be able to redraw or push away the question.
  process.stderr.write(`${stripControls(message).replace(/\s+/g, " ")} [y/N] `);
  for await (const line of console) {
    return /^y(es)?$/i.test(String(line).trim());
  }
  return false;
}

function envOrThrow(name: string, defaultValue?: string, required = false): string {
  const value = env(name, defaultValue);
  if (required && !value) throw new CliError(`Missing ${name}. Set it in env or .env.`, 4);
  return value ?? "";
}

class Plane {
  private readonly baseUrl: string;
  private readonly workspace: string;
  private readonly token: string;

  constructor() {
    this.baseUrl = envOrThrow("PLANE_BASE_URL", "https://api.plane.so").replace(/\/+$/, "");
    // Encode once here: a workspace with reserved characters must not rewrite the path.
    this.workspace = encodeURIComponent(envOrThrow("PLANE_WORKSPACE", undefined, true));
    this.token = process.env.PLANE_API_TOKEN || envOrThrow("PLANE_API_KEY", undefined, true);
  }

  async request<T = JsonValue>(
    method: string,
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    body?: JsonObject,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined) url.searchParams.append(key, String(value));
    }

    const headers: Record<string, string> = {
      "X-API-Key": this.token,
      Accept: "application/json",
    };

    const init: RequestInit = { method, headers, redirect: "manual" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    for (let attempt = 0; attempt < 4; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(url, init);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new CliError(`Plane API connection failed: ${reason}`);
      }

      if (response.status >= 300 && response.status < 400) {
        throw new CliError(`Plane API redirected (${response.status}) to ${response.headers.get("location") ?? "unknown"}. Refusing to follow with credentials; check PLANE_BASE_URL.`);
      }

      const raw = await response.text();
      if (response.status === 429 && attempt < 3) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * (attempt + 1));
        continue;
      }
      if (!response.ok) {
        throw new CliError(`Plane API ${response.status} ${response.statusText}: ${raw.slice(0, 300)}`);
      }

      if (!raw) return null as T;
      try {
        return JSON.parse(raw) as T;
      } catch {
        throw new CliError(`Plane API returned non-JSON response (${response.status}): ${raw.slice(0, 300)}`);
      }
    }

    throw new CliError("Plane API rate limit exceeded after retries.");
  }

  me(): Promise<JsonValue> {
    return this.request("GET", "/api/v1/users/me/");
  }

  projects(perPage = 100, cursor?: string): Promise<PlaneList<Project>> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/projects/`, {
      per_page: perPage,
      cursor,
    });
  }

  members(perPage = 100, cursor?: string): Promise<PlaneList<Member>> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/members/`, {
      per_page: perPage,
      cursor,
    });
  }

  project(projectId: string): Promise<Project> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/`);
  }

  labels(projectId: string): Promise<Label[]> {
    return this.allPages<Label>(`/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/labels/`);
  }

  states(projectId: string, perPage = 100): Promise<PlaneList<State>> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/states/`, {
      per_page: perPage,
    });
  }

  issues(projectId: string, perPage = 20, cursor?: string, expand = "state,assignees,labels"): Promise<PlaneList<Issue>> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/work-items/`, {
      per_page: perPage,
      cursor,
      expand,
    });
  }

  searchIssues(query: string, projectId?: string, limit = 10): Promise<PlaneList<Issue>> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/work-items/search/`, {
      search: query,
      limit,
      project_id: projectId,
    });
  }

  issueDetail(projectId: string, issueId: string, expand = "state,assignees,labels"): Promise<JsonValue> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(issueId)}/`, {
      expand,
    });
  }

  createIssue(projectId: string, payload: JsonObject): Promise<JsonValue> {
    return this.request("POST", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/work-items/`, undefined, payload);
  }

  updateIssue(projectId: string, issueId: string, payload: JsonObject): Promise<JsonValue> {
    return this.request("PATCH", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(issueId)}/`, undefined, payload);
  }

  deleteIssue(projectId: string, issueId: string): Promise<JsonValue> {
    return this.request("DELETE", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(issueId)}/`);
  }

  issueComments(projectId: string, issueId: string): Promise<IssueComment[]> {
    return this.allPages<IssueComment>(`/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(issueId)}/comments/`);
  }

  issueActivities(projectId: string, issueId: string): Promise<IssueActivity[]> {
    return this.allPages<IssueActivity>(`/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(issueId)}/activities/`);
  }

  createIssueComment(projectId: string, issueId: string, html: string): Promise<IssueComment> {
    return this.request("POST", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(issueId)}/comments/`, undefined, {
      comment_html: html,
    });
  }

  createIssueAttachment(projectId: string, issueId: string, payload: JsonObject): Promise<AttachmentResponse> {
    return this.request("POST", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}/issue-attachments/`, undefined, payload);
  }

  completeIssueAttachment(projectId: string, issueId: string, attachmentId: string): Promise<JsonValue> {
    return this.request("PATCH", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}/issue-attachments/${encodeURIComponent(attachmentId)}/`, undefined, {
      is_uploaded: true,
    });
  }

  issueAttachments(projectId: string, issueId: string): Promise<JsonValue> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}/issue-attachments/`);
  }

  // Resolves one attachment's presigned storage URL. Plane answers with a redirect,
  // which request() refuses to follow, so the API key never reaches the storage host.
  async issueAttachmentUrl(projectId: string, issueId: string, attachmentId: string): Promise<string> {
    const url = new URL(`${this.baseUrl}/api/v1/workspaces/${this.workspace}/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}/issue-attachments/${encodeURIComponent(attachmentId)}/`);

    let response: Response;
    try {
      response = await fetch(url, { headers: { "X-API-Key": this.token, Accept: "application/json" }, redirect: "manual" });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CliError(`Plane API connection failed: ${reason}`);
    }

    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) {
      const raw = await response.text();
      throw new CliError(`Plane API ${response.status} ${response.statusText}: no download link for attachment ${attachmentId}: ${raw.slice(0, 300)}`);
    }
    // The link is server-supplied and bun's fetch also reads file: URLs, so only web schemes pass.
    const target = new URL(location, url);
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      throw new CliError(`Refusing attachment download link with scheme ${target.protocol}`);
    }
    return target.toString();
  }

  issueByKey(issueKey: string): Promise<JsonValue> {
    return this.request("GET", `/api/v1/workspaces/${this.workspace}/work-items/${encodeURIComponent(issueKey)}/`);
  }

  advancedSearchIssues(payload: JsonObject): Promise<JsonValue> {
    return this.request("POST", `/api/v1/workspaces/${this.workspace}/work-items/advanced-search/`, undefined, payload);
  }

  private async allPages<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    do {
      const page: PlaneList<T> = await this.request("GET", path, { per_page: 100, cursor });
      items.push(...results<T>(page));
      cursor = page.next_page_results ? page.next_cursor : undefined;
    } while (cursor);
    return items;
  }

  async allProjects(): Promise<Project[]> {
    const projects: Project[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.projects(100, cursor);
      projects.push(...results<Project>(page));
      cursor = page.next_page_results ? page.next_cursor : undefined;
    } while (cursor);
    return projects;
  }

  // A name/email lookup must not miss someone on a later page.
  async allMembers(): Promise<Member[]> {
    const members: Member[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.members(100, cursor);
      members.push(...results<Member>(page));
      cursor = page.next_page_results ? page.next_cursor : undefined;
    } while (cursor);
    return members;
  }

  async allProjectIssues(projectId: string, perPage = 100): Promise<Issue[]> {
    const issues: Issue[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.issues(projectId, perPage, cursor);
      issues.push(...results<Issue>(page));
      cursor = page.next_page_results ? page.next_cursor : undefined;
    } while (cursor);
    return issues;
  }

  async assignedIssues(userId: string, options: { projectId?: string; perPage?: number } = {}): Promise<PlaneList<Issue>> {
    const allProjects = await this.allProjects();
    const targetProjects = options.projectId
      ? allProjects.filter((project) => project.id === options.projectId)
      : allProjects.filter((project) => project.is_member !== false);

    const issueGroups = await Promise.all(targetProjects.map(async (project) => {
      if (!project.id) return [];
      let projectIssues: Issue[];
      try {
        projectIssues = await this.allProjectIssues(project.id, options.perPage ?? 100);
      } catch (error) {
        if (!options.projectId && error instanceof CliError && error.message.includes("Plane API 403")) {
          return [];
        }
        throw error;
      }

      const assignedIssues: Issue[] = [];
      for (const issue of projectIssues) {
        const assigned = issue.assignees?.some((assignee) => assignee.id === userId);
        if (!assigned) continue;
        assignedIssues.push({
          ...issue,
          project__identifier: issue.project__identifier ?? issue.project_identifier ?? project.identifier,
          project: issue.project ?? project.id,
        });
      }
      return assignedIssues;
    }));

    const issues = issueGroups.flat();
    issues.sort((left, right) => (Number(right.sort_order ?? 0) - Number(left.sort_order ?? 0)));
    return {
      count: issues.length,
      total_count: issues.length,
      total_results: issues.length,
      next_page_results: false,
      results: issues,
    };
  }
}

function results<T>(data: PlaneList<T> | T[] | JsonValue): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as PlaneList<T>;
    if (Array.isArray(obj.results)) return obj.results;
    if (Array.isArray(obj.issues)) return obj.issues;
  }
  return [];
}

async function pickProject(api: Plane, value?: string): Promise<string> {
  const target = value ?? process.env.PLANE_PROJECT;
  if (!target) throw new CliError("Pass --project or set PLANE_PROJECT.", 2);
  if (UUID_RE.test(target)) return target;

  const projects = await api.allProjects();
  const lowered = target.toLowerCase();
  const matches = projects.filter(
    (project) =>
      String(project.identifier ?? "").toLowerCase() === lowered ||
      String(project.name ?? "").toLowerCase() === lowered,
  );
  if (matches.length === 1 && matches[0].id) return matches[0].id;

  const loose = projects.filter((project) => String(project.name ?? "").toLowerCase().includes(lowered));
  if (loose.length === 1 && loose[0].id) return loose[0].id;

  if (matches.length === 0 && loose.length === 0) {
    throw new CliError(`No project matched '${target}'. Run: plane projects`, 3);
  }

  const names = [...matches, ...loose].map((project) => `${project.identifier}:${project.name}`).join(", ");
  throw new CliError(`Project '${target}' is ambiguous: ${names}`, 3);
}

async function pickState(api: Plane, projectId: string, value?: string): Promise<string | undefined> {
  if (!value || UUID_RE.test(value)) return value;

  const states = results<State>(await api.states(projectId));
  const lowered = value.toLowerCase();
  const matches = states.filter(
    (state) =>
      String(state.name ?? "").toLowerCase() === lowered ||
      String(state.group ?? "").toLowerCase() === lowered,
  );
  if (matches.length === 1) return matches[0].id;

  const loose = states.filter((state) => String(state.name ?? "").toLowerCase().includes(lowered));
  if (loose.length === 1) return loose[0].id;

  if (matches.length === 0 && loose.length === 0) {
    throw new CliError("No state matched '" + value + "'. Run: plane states --project <project>", 3);
  }

  const names = [...matches, ...loose].map((state) => `${state.name}(${state.group})`).join(", ");
  throw new CliError(`State '${value}' is ambiguous: ${names}`, 3);
}

// Filter variant of pickState: a group name ("completed") means every state in that group.
async function pickStates(api: Plane, projectId: string, value: string): Promise<string[]> {
  if (!value) throw new CliError("--state must not be empty", 2);
  if (UUID_RE.test(value)) return [value];
  const states = results<State>(await api.states(projectId));
  const lowered = value.toLowerCase();
  if (!states.some((state) => state.name?.toLowerCase() === lowered)) {
    const group = states.filter((state) => state.group?.toLowerCase() === lowered);
    if (group.length > 0) return group.flatMap((state) => state.id ?? []);
  }
  return [pickByName(states, value, "state", (state) => [state.name])];
}

// Exact match on any of an item's names wins over a substring match; anything but one hit is an error.
function pickByName<T extends { id?: string }>(items: T[], value: string, kind: string, namesOf: (item: T) => (string | undefined)[]): string {
  const lowered = value.toLowerCase();
  const exact = items.filter((item) => namesOf(item).some((name) => name?.toLowerCase() === lowered));
  const matches = exact.length > 0 ? exact : items.filter((item) => namesOf(item).some((name) => name?.toLowerCase().includes(lowered)));
  if (matches.length === 1 && matches[0].id) return matches[0].id;

  const names = (list: T[]) => list.map((item) => namesOf(item)[0]).join(", ");
  if (matches.length === 0) throw new CliError(`No ${kind} matched '${value}'. Available: ${names(items)}`, 3);
  throw new CliError(`${kind} '${value}' is ambiguous: ${names(matches)}`, 3);
}

function memberNames(member: Member): (string | undefined)[] {
  return [member.display_name, member.email, [member.first_name, member.last_name].filter(Boolean).join(" ")];
}

// Resolves --assignee values: UUID, "me", or a member's display name, email or full name.
async function pickMembers(api: Plane, values: string[]): Promise<string[]> {
  let members: Member[] | undefined;
  const ids: string[] = [];
  for (const value of rejectEmpty(values, "--assignee")) {
    if (UUID_RE.test(value)) {
      ids.push(value);
    } else if (value.toLowerCase() === "me") {
      const me = (await api.me()) as User;
      if (!me.id) throw new CliError("Could not resolve current user id.", 4);
      ids.push(me.id);
    } else {
      members ??= (await api.allMembers()).map(flattenMember);
      ids.push(pickByName(members, value, "member", memberNames));
    }
  }
  return ids;
}

async function pickLabels(api: Plane, projectId: string, values: string[]): Promise<string[]> {
  if (rejectEmpty(values, "--label").every((value) => UUID_RE.test(value))) return values;
  const labels = await api.labels(projectId);
  return values.map((value) => (UUID_RE.test(value) ? value : pickByName(labels, value, "label", (label) => [label.name])));
}

// Within one flag any value matches; different flags must all match. The server ignores these as query params.
function filterIssues(issues: Issue[], { stateIds, labelIds, assigneeIds, open }: IssueFilter): Issue[] {
  const hits = (wanted: string[] | undefined, items: { id?: string }[] = []) =>
    !wanted || items.some((item) => item.id !== undefined && wanted.includes(item.id));
  return issues.filter((issue) => {
    const state = typeof issue.state === "object" ? issue.state : { id: issue.state };
    if (open && (state.group === "completed" || state.group === "cancelled")) return false;
    return hits(stateIds, [state]) && hits(labelIds, issue.labels) && hits(assigneeIds, issue.assignees);
  });
}

function issueLabel(issue: Issue): string {
  const projectIdentifier = issue.project__identifier ?? issue.project_identifier;
  const prefix = projectIdentifier ? `${projectIdentifier}-` : "";
  const ident = issue.sequence_id === undefined ? "" : `${prefix}${issue.sequence_id}`;
  return [ident, issue.name].filter(Boolean).join(" ") || String(issue.id ?? "");
}

async function pickIssue(api: Plane, projectId: string, value: string): Promise<PickedIssue> {
  if (UUID_RE.test(value)) return { id: value, label: value };

  const found = results<Issue>(await api.searchIssues(value, projectId, 10));
  const lowered = value.toLowerCase();
  const keyMatch = KEY_RE.exec(value);
  const exact = found.filter((issue) => {
    const projectIdentifier = issue.project__identifier ?? issue.project_identifier;
    const ident = `${projectIdentifier}-${issue.sequence_id}`.toLowerCase();
    if (lowered === ident || value === String(issue.sequence_id)) return true;
    return !projectIdentifier && keyMatch?.[2] === String(issue.sequence_id);
  });
  if (exact.length === 1 && exact[0].id) return { id: exact[0].id, label: issueLabel(exact[0]) };

  if (keyMatch || /^\d+$/.test(value)) {
    if (exact.length === 0) throw new CliError(`No issue matched '${value}'.`, 3);
    const keyNames = exact.map((issue) => issueLabel(issue)).join(", ");
    throw new CliError(`Issue '${value}' is ambiguous: ${keyNames}`, 3);
  }

  if (found.length === 1 && found[0].id) return { id: found[0].id, label: issueLabel(found[0]) };

  if (found.length === 0) throw new CliError(`No issue matched '${value}'.`, 3);

  const names = found.map((issue) => issueLabel(issue)).join(", ");
  throw new CliError(`Issue '${value}' is ambiguous: ${names}`, 3);
}

// Resolves issue arguments, taking the project from a KEY-123 prefix so --project is only needed for other forms.
// Several arguments must be keys or UUIDs: free text there is most likely an unquoted state name.
async function resolveIssues(api: Plane, values: string[], projectFlag?: string): Promise<ResolvedIssue[]> {
  const loose = values.length > 1 ? values.find((value) => !KEY_RE.test(value) && !UUID_RE.test(value)) : undefined;
  if (loose !== undefined) {
    throw new CliError(`With several issues each must be a key or UUID, got '${loose}'. Quote a state name that has spaces.`, 2);
  }

  const flagProject = projectFlag === undefined ? undefined : await pickProject(api, projectFlag);
  const resolved: ResolvedIssue[] = [];
  for (const value of values) {
    const key = KEY_RE.exec(value);
    let found: Issue | undefined;
    if (key) {
      try {
        found = (await api.issueByKey(value.toUpperCase())) as Issue;
      } catch (error) {
        // 404: no such issue, or a server without this endpoint. 403: unknown prefix. The search below settles which.
        if (!(error instanceof CliError) || !/^Plane API 40[34] /.test(error.message)) throw error;
      }
    }
    if (found?.id && found.project) {
      if (flagProject && found.project !== flagProject) throw new CliError(`${value} is not in project '${projectFlag}'.`, 3);
      resolved.push({ id: found.id, label: `${value.toUpperCase()} ${found.name ?? ""}`.trim(), projectId: found.project });
      continue;
    }
    const projectId = flagProject ?? (await pickProject(api, key?.[1]));
    resolved.push({ ...(await pickIssue(api, projectId, value)), projectId });
  }
  return resolved;
}

// Applies one change to every issue. Payloads are built before the first write, so a bad state, label or
// assignee changes nothing. A failed write is reported and the rest still run; any failure exits 1.
async function updateIssues(api: Plane, issues: ResolvedIssue[], buildFor: (projectId: string) => Promise<JsonObject>, json: boolean): Promise<void> {
  const payloads = new Map<string, JsonObject>();
  for (const { projectId } of issues) {
    if (!payloads.has(projectId)) payloads.set(projectId, await buildFor(projectId));
  }

  const updated: { label: string; projectId: string; data: JsonValue }[] = [];
  for (const { id, label, projectId } of issues) {
    try {
      updated.push({ label, projectId, data: await api.updateIssue(projectId, id, payloads.get(projectId) ?? {}) });
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      printError(`FAILED ${label}: ${error.message}`);
    }
  }

  if (json) {
    if (issues.length > 1) printJson(updated.map(({ data }) => data));
    else if (updated[0]) printJson(updated[0].data);
  } else if (updated.length > 0) {
    // The update response is what the server saved, but with ids for state and assignees.
    const names = new Map<string, string>();
    for (const projectId of payloads.keys()) {
      for (const state of results<State>(await api.states(projectId))) names.set(state.id ?? "", state.name ?? "");
    }
    for (const member of (await api.allMembers()).map(flattenMember)) names.set(member.id ?? "", member.display_name ?? "");
    for (const { label, data } of updated) {
      const { state, assignees } = data as { state?: string; assignees?: string[] };
      const people = (assignees ?? []).map((id) => names.get(id) ?? id).join(", ");
      print(`${label}  [${names.get(state ?? "") ?? state ?? ""}]  ${people || "unassigned"}`);
    }
  }
  if (updated.length < issues.length) throw new CliError(`${issues.length - updated.length} of ${issues.length} updates failed.`);
}

async function uploadToBucket(uploadData: UploadData | undefined, file: ReturnType<typeof Bun.file>, name: string): Promise<void> {
  if (!uploadData?.url) throw new CliError("Attachment API returned no upload URL.");

  const form = new FormData();
  for (const [key, value] of Object.entries(uploadData.fields ?? {})) form.append(key, value);
  form.append("file", file, name);

  let response: Response;
  try {
    response = await fetch(uploadData.url, { method: "POST", body: form });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError(`Attachment storage upload failed: ${reason}`);
  }

  if (response.status === 413) {
    throw new CliError("Attachment storage upload 413: file exceeds the server upload size limit (nginx client_max_body_size / FILE_SIZE_LIMIT).");
  }
  if (!response.ok) {
    const raw = await response.text();
    throw new CliError(`Attachment storage upload ${response.status} ${response.statusText}: ${raw.slice(0, 300)}`);
  }
}

// Saves each attachment into dir and returns the written paths, in list order.
// Names come from the server, so only the basename is used; a repeated or unusable name gets the attachment id.
async function downloadAttachments(api: Plane, projectId: string, issueId: string, attachments: Attachment[], dir: string): Promise<string[]> {
  const paths: string[] = [];
  const used = new Set<string>();

  for (const attachment of attachments) {
    const id = attachment.id;
    if (!id) throw new CliError("Attachment API returned an attachment without an id.");

    const base = (attachment.attributes?.name ?? "").split(/[\\/]/).pop() ?? "";
    let name = base === "" || base === "." || base === ".." ? id : base;
    if (used.has(name)) name = `${id}-${name}`;
    used.add(name);

    const location = await api.issueAttachmentUrl(projectId, issueId, id);
    let response: Response;
    try {
      response = await fetch(location);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CliError(`Attachment storage download failed: ${reason}`);
    }
    if (!response.ok) {
      const raw = await response.text();
      throw new CliError(`Attachment storage download ${response.status} ${response.statusText}: ${raw.slice(0, 300)}`);
    }

    const path = join(dir, name);
    await Bun.write(path, response);
    paths.push(path);
  }

  return paths;
}

function textToHtml(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("");
}

// Text of a file named by a flag; "-" is stdin.
async function readTextFile(path: string): Promise<string> {
  const file = path === "-" ? Bun.stdin : Bun.file(path);
  if (path !== "-" && !(await file.exists())) throw new CliError(`File not found: ${path}`);
  return file.text();
}

function parseCliArgs(args: string[]): ParsedCliArgs {
  try {
    return parseArgs({ args, options: FLAG_OPTIONS, allowPositionals: true, strict: true }) as ParsedCliArgs;
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error), 2);
  }
}

function getFlag(args: ParsedCliArgs, name: string): string | undefined {
  const value = args.values[name.replace(/^--/, "")];
  return typeof value === "string" ? value : undefined;
}

function getRepeatFlag(args: ParsedCliArgs, name: string): string[] | undefined {
  const value = args.values[name.replace(/^--/, "")];
  if (Array.isArray(value)) return value;
  return typeof value === "string" ? [value] : undefined;
}

function hasFlag(args: ParsedCliArgs, name: string): boolean {
  return args.values[name.replace(/^--/, "")] === true;
}

// Flag presence, not truthiness: an explicitly passed "" clears a field rather than being dropped.
function hasValue(args: ParsedCliArgs, name: string): boolean {
  return args.values[name.replace(/^--/, "")] !== undefined;
}

// Repeatable flags cannot clear a field the way a scalar "" can, so an empty value is a mistake.
function rejectEmpty(values: string[], name: string): string[] {
  if (values.some((value) => !value)) throw new CliError(`${name} must not be empty`, 2);
  return values;
}

async function buildPayload(args: ParsedCliArgs, api: Plane, projectId: string, requireName = false): Promise<JsonObject> {
  const payload: JsonObject = {};
  const name = getFlag(args, "--name");
  const description = getFlag(args, "--description");
  const descriptionFile = getFlag(args, "--description-file");
  const priority = getFlag(args, "--priority");
  const state = getFlag(args, "--state");
  const assignees = getRepeatFlag(args, "--assignee");
  const labels = getRepeatFlag(args, "--label");
  const startDate = getFlag(args, "--start-date");
  const targetDate = getFlag(args, "--target-date");

  if (name !== undefined) {
    if (!name) throw new CliError("--name must not be empty", 2);
    payload.name = name;
  } else if (requireName) {
    throw new CliError("--name is required", 2);
  }

  if (description !== undefined && descriptionFile !== undefined) throw new CliError("Use either --description or --description-file", 2);
  if (hasValue(args, "--description")) {
    payload.description_html = textToHtml(description ?? "");
    payload.description_stripped = description ?? "";
  }
  if (descriptionFile !== undefined) {
    const markdown = await readTextFile(descriptionFile);
    if (!markdown.trim()) throw new CliError('Refusing to send an empty description file; use --description "" to clear it.', 2);
    const html = markdownToHtml(markdown);
    payload.description_html = html;
    payload.description_stripped = htmlToText(html);
  }

  if (priority !== undefined) {
    if (!priority) throw new CliError("--priority must be one of: urgent, high, medium, low, none", 2);
    if (!PRIORITIES.has(priority)) throw new CliError("--priority must be one of: urgent, high, medium, low, none", 2);
    payload.priority = priority;
  }

  if (state !== undefined) payload.state = (await pickState(api, projectId, state)) ?? "";
  if (assignees !== undefined) payload.assignees = await pickMembers(api, assignees);
  if (labels !== undefined) payload.labels = await pickLabels(api, projectId, labels);
  if (startDate !== undefined) payload.start_date = startDate;
  if (targetDate !== undefined) payload.target_date = targetDate;

  if (Object.keys(payload).length === 0) throw new CliError("No fields to send.", 2);
  return payload;
}

// All text output goes through these two, because names and messages from the server are untrusted.
function print(text: string): void {
  console.log(stripControls(text));
}

function printError(text: string): void {
  console.error(stripControls(text));
}

function printJson(data: JsonValue): void {
  console.log(JSON.stringify(data, null, 2));
}

function printProjects(data: PlaneList<Project>): void {
  for (const project of results<Project>(data)) {
    print(`${String(project.identifier ?? "").padEnd(10)} ${project.id}  ${project.name}`);
  }
  if (data.next_page_results) printError(`next_cursor=${data.next_cursor}`);
}

function flattenMember(entry: Member): Member {
  return entry.member ?? entry;
}

export function matchMembers(members: Member[], search?: string): Member[] {
  if (!search) return members;
  const lowered = search.toLowerCase();
  return members.filter((member) =>
    `${member.display_name ?? ""} ${member.email ?? ""}`.toLowerCase().includes(lowered),
  );
}

function printMembers(members: Member[]): void {
  for (const member of members) {
    print(`${String(member.display_name ?? "").padEnd(20)} ${member.id}  ${member.email ?? ""}`);
  }
}

function stateName(state: Issue["state"]): string {
  if (state && typeof state === "object") return state.name ?? state.id ?? "";
  return state ?? "";
}

function printIssues(data: PlaneList<Issue>): void {
  for (const issue of results<Issue>(data)) {
    const projectIdentifier = issue.project__identifier ?? issue.project_identifier;
    const prefix = projectIdentifier ? `${projectIdentifier}-` : "";
    const ident = `${prefix}${issue.sequence_id ?? ""}`;
    print(
      `${ident.padEnd(12)} ${issue.id}  ${stateName(issue.state).padEnd(16)} ${String(issue.priority ?? "").padEnd(7)} ${issue.name}`,
    );
  }
  if (data.next_page_results) printError(`next_cursor=${data.next_cursor}`);
}

function shortTime(value?: string): string {
  return (value ?? "").slice(0, 16).replace("T", " ");
}

function printIssueDetail(label: string, issue: IssueDetail, attachments: Attachment[], commentCount: number): void {
  const list = (items: (string | undefined)[]) => items.filter(Boolean).join(", ") || "none";
  print(label);
  print(`State: ${stateName(issue.state)} | Priority: ${issue.priority ?? "none"} | Assignees: ${list((issue.assignees ?? []).map((user) => user.display_name))} | Labels: ${list((issue.labels ?? []).map((item) => item.name))}`);
  print(`Start: ${issue.start_date ?? "-"} | Due: ${issue.target_date ?? "-"} | Created: ${shortTime(issue.created_at)} | Updated: ${shortTime(issue.updated_at)}`);
  print(`\n${htmlToText(issue.description_html ?? "") || "(no description)"}`);
  print(`\nAttachments: ${attachments.length} | Comments: ${commentCount}`);
  printAttachments(attachments);
}

function describeActivity({ verb, field, old_value: before, new_value: after, comment }: IssueActivity): string {
  if (!field) return comment ?? verb ?? "";
  if (field === "description") return "edited the description";
  // Attachment values are storage keys: WORKSPACE/32-hex-chars-NAME.
  if (field === "attachment") return `${verb} attachment ${(after || before || "").replace(/^.*\/[0-9a-f]{32}-/, "")}`.trim();
  if (field === "labels" || field === "assignees") return `${field}: ${after ? `added ${after}` : `removed ${before}`}`;
  return `${field.replace(/_/g, " ")}: ${before || "none"} → ${after || "none"}`;
}

function byCreatedAt(left: { created_at?: string }, right: { created_at?: string }): number {
  return (left.created_at ?? "").localeCompare(right.created_at ?? "");
}

function printStates(data: PlaneList<State>): void {
  for (const state of results<State>(data)) {
    print(`${String(state.name ?? "").padEnd(20)} ${state.id}  ${state.group ?? ""}`);
  }
}

function printAttachments(attachments: Attachment[], paths?: string[]): void {
  attachments.forEach((attachment, index) => {
    const { name, size, type } = attachment.attributes ?? {};
    print(`${attachment.id}  ${String(size ?? "").padStart(9)}  ${String(type ?? "").padEnd(24)} ${paths?.[index] ?? name ?? ""}`);
  });
}

function usage(): string {
  return `Small CLI for Plane routine ops.

Usage:
  plane [--json] me
  plane [--json] projects [--per-page N] [--cursor CURSOR]
  plane [--json] members [SEARCH] [--per-page N] [--cursor CURSOR]
  plane [--json] states --project PROJECT
  plane [--json] issues list [--project PROJECT] [--per-page N] [--cursor CURSOR]
  plane [--json] issues list [--project PROJECT] [--state STATE] [--label LABEL] [--assignee USER] [--open] [--all]
  plane [--json] issues mine [--project PROJECT] [--assignee USER]
  plane [--json] issues search QUERY [--project PROJECT] [--limit N]
  plane [--json] issues get ISSUE [--project PROJECT]
  plane [--json] issues create [--project PROJECT] --name NAME [fields]
  plane [--json] issues update ISSUE... [--project PROJECT] [fields]
  plane [--json] issues state ISSUE... STATE [--project PROJECT]
  plane [--json] issues comment ISSUE TEXT [--project PROJECT]
  plane [--json] issues comment ISSUE --file FILE.md [--project PROJECT]
  plane [--json] issues comments ISSUE [--project PROJECT]
  plane [--json] issues history ISSUE [--project PROJECT]
  plane [--json] issues attach ISSUE FILE [--project PROJECT] [--type MIME]
  plane [--json] issues attachments ISSUE [--project PROJECT] [--download DIR]
  plane [--json] issues delete ISSUE [--project PROJECT]
  plane [--json] issues key PROJECT-123
  plane [--json] issues advanced-search --json-body JSON

ISSUE is a key (DEMO-123, project taken from the prefix), a UUID, or text matching one issue.
ISSUE... takes several keys or UUIDs; each is resolved before anything is changed.

List filters (each walks every page):
  --state STATE          state name, or a group: backlog, unstarted, started, completed, cancelled
  --label LABEL          repeatable, any match
  --assignee USER        repeatable, any match
  --open                 leave out completed and cancelled states
  --all                  every page, no filter

Comments are Markdown. --file - reads stdin; use --file for text that starts with a dash.

Fields:
  --description TEXT     plain text, one paragraph per line
  --description-file FILE.md   Markdown; - reads stdin
  --priority urgent|high|medium|low|none
  --state STATE
  --assignee USER        repeatable; me, display name, email, full name or UUID; replaces current assignees
  --label LABEL          repeatable; name or UUID; replaces current labels
  --start-date YYYY-MM-DD
  --target-date YYYY-MM-DD
  --type MIME            attach only; defaults to detection from the file extension
  --download DIR         attachments only; save every attachment into DIR

Advanced search:
  --json-body JSON        raw JSON request body

Confirmation:
  issues delete prompts y/N on stderr. Pass --yes or -y to skip. In a
  non-interactive shell (piped/CI), --yes is required or the command aborts.
`;
}

function parseNumber(value: string | undefined, fallback: number, name: string): number {
  if (!value) return fallback;
  if (!/^\d+$/.test(value) || Number.parseInt(value, 10) < 1) {
    throw new CliError(`${name} must be a positive integer`);
  }
  return Number.parseInt(value, 10);
}

function bodyFromArgs(args: ParsedCliArgs): JsonObject | undefined {
  const jsonBody = getFlag(args, "--json-body");
  if (!jsonBody) return undefined;

  try {
    return JSON.parse(jsonBody) as JsonObject;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError(`--json-body is not valid JSON: ${reason}`);
  }
}

// Resolves the command path (e.g. ["issues", "list"]) and enforces its flag set and arity.
function resolveCommand(parsed: ParsedCliArgs): { spec: CommandSpec; positionals: string[] } {
  const args = parsed.positionals;
  const path = args[0] === "issues" && args[1] ? `issues ${args[1]}` : (args[0] ?? "");
  const spec = COMMANDS[path];
  if (!spec) {
    if (!args[0]) throw new CliError(`Missing command.\n\n${usage()}`, 2);
    throw new CliError(`Unknown command: ${path}\n\n${usage()}`, 2);
  }

  const allowed = new Set([...(spec.flags ?? []), ...GLOBAL_FLAGS]);
  for (const key of Object.keys(parsed.values)) {
    if (parsed.values[key] === undefined || allowed.has(key)) continue;
    throw new CliError(`${path} does not accept --${key}`, 2);
  }

  const positionals = args[0] === "issues" ? args.slice(2) : args.slice(1);
  const count = spec.joinsPositionals && positionals.length > 0 ? 1 : positionals.length;
  if (spec.minArgs !== undefined && count < spec.minArgs) {
    throw new CliError(`${path} requires ${spec.minArgs} argument${spec.minArgs === 1 ? "" : "s"}`, 2);
  }
  if (spec.maxArgs !== undefined && count > spec.maxArgs) {
    throw new CliError(`${path} takes at most ${spec.maxArgs} argument${spec.maxArgs === 1 ? "" : "s"}: ${positionals.join(" ")}`, 2);
  }
  return { spec, positionals };
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const parsed = parseCliArgs(rawArgs);
  if (rawArgs.length === 0 || hasFlag(parsed, "--help")) {
    print(usage());
    return;
  }

  const json = hasFlag(parsed, "--json");
  ASSUME_YES = hasFlag(parsed, "--yes");
  const { positionals: positional } = resolveCommand(parsed);
  const cmd = parsed.positionals[0] ?? "";
  const issueCmd = parsed.positionals[1];
  const api = new Plane();

  if (cmd === "me") {
    printJson(await api.me());
    return;
  }

  if (cmd === "projects") {
    const data = await api.projects(parseNumber(getFlag(parsed, "--per-page"), 100, "--per-page"), getFlag(parsed, "--cursor"));
    json ? printJson(data as JsonValue) : printProjects(data);
    return;
  }

  if (cmd === "members") {
    if (positional[0]) {
      // A lookup pages through every member at full page size; paging flags would be silent no-ops.
      for (const flag of ["per-page", "cursor"]) {
        if (parsed.values[flag] !== undefined) throw new CliError(`members SEARCH does not accept --${flag} (a lookup walks all pages)`, 2);
      }
      // A name/email lookup pages through every member so a match on a later page is not missed.
      const members = matchMembers((await api.allMembers()).map(flattenMember), positional[0]);
      json ? printJson(members as JsonValue) : printMembers(members);
      return;
    }
    const data = await api.members(parseNumber(getFlag(parsed, "--per-page"), 100, "--per-page"), getFlag(parsed, "--cursor"));
    const members = results<Member>(data).map(flattenMember);
    json ? printJson(members as JsonValue) : printMembers(members);
    if (data.next_page_results) printError(`next_cursor=${data.next_cursor}`);
    return;
  }

  if (cmd === "states") {
    const projectId = await pickProject(api, getFlag(parsed, "--project"));
    const data = await api.states(projectId);
    json ? printJson(data as JsonValue) : printStates(data);
    return;
  }

  if (issueCmd === "key") {
    printJson(await api.issueByKey(positional[0]));
    return;
  }

  if (issueCmd === "advanced-search") {
    const body = bodyFromArgs(parsed);
    if (!body) throw new CliError("issues advanced-search requires --json-body", 2);
    printJson(await api.advancedSearchIssues(body));
    return;
  }

  if (issueCmd === "mine") {
    const [assigneeId] = await pickMembers(api, [getRepeatFlag(parsed, "--assignee")?.[0] ?? "me"]);
    const projectValue = getFlag(parsed, "--project");
    const projectId = projectValue ? await pickProject(api, projectValue) : undefined;
    const data = await api.assignedIssues(assigneeId, {
      projectId,
      perPage: parseNumber(getFlag(parsed, "--per-page"), 100, "--per-page"),
    });
    json ? printJson(data as JsonValue) : printIssues(data);
    return;
  }

  const projectFlag = getFlag(parsed, "--project");

  if (issueCmd === "list") {
    const walksAll = ["state", "label", "assignee", "open", "all"].some((flag) => parsed.values[flag] !== undefined);
    if (walksAll) {
      for (const flag of ["per-page", "cursor"]) {
        if (parsed.values[flag] !== undefined) throw new CliError(`issues list with a filter or --all does not accept --${flag} (it walks all pages)`, 2);
      }
    }
    const projectId = await pickProject(api, projectFlag);
    const { identifier } = await api.project(projectId);

    let data: PlaneList<Issue>;
    if (walksAll) {
      const state = getFlag(parsed, "--state");
      const labels = getRepeatFlag(parsed, "--label");
      const assignees = getRepeatFlag(parsed, "--assignee");
      const filter: IssueFilter = {
        stateIds: state === undefined ? undefined : await pickStates(api, projectId, state),
        labelIds: labels && await pickLabels(api, projectId, labels),
        assigneeIds: assignees && await pickMembers(api, assignees),
        open: hasFlag(parsed, "--open"),
      };
      const issues = filterIssues(await api.allProjectIssues(projectId), filter);
      data = { count: issues.length, total_count: issues.length, total_results: issues.length, next_page_results: false, results: issues };
      if (issues.length === 0) printError("No issues matched.");
    } else {
      data = await api.issues(
        projectId,
        parseNumber(getFlag(parsed, "--per-page"), 20, "--per-page"),
        getFlag(parsed, "--cursor"),
      );
    }
    // List rows carry no project identifier, and a bare number is not a usable key.
    data = { ...data, results: results<Issue>(data).map((issue) => ({ ...issue, project__identifier: identifier })) };
    json ? printJson(data as JsonValue) : printIssues(data);
    return;
  }

  if (issueCmd === "search") {
    const query = positional.join(" ");
    const projectId = await pickProject(api, projectFlag);
    const data = await api.searchIssues(query, projectId, parseNumber(getFlag(parsed, "--limit"), 10, "--limit"));
    json ? printJson(data as JsonValue) : printIssues(data);
    return;
  }

  if (issueCmd === "get") {
    const [{ id: issueId, label, projectId }] = await resolveIssues(api, positional, projectFlag);
    if (json) {
      printJson(await api.issueDetail(projectId, issueId));
      return;
    }
    const [detail, attachments, comments] = await Promise.all([
      api.issueDetail(projectId, issueId),
      api.issueAttachments(projectId, issueId),
      api.issueComments(projectId, issueId),
    ]);
    printIssueDetail(label, detail as IssueDetail, results<Attachment>(attachments), comments.length);
    return;
  }

  if (issueCmd === "create") {
    const projectId = await pickProject(api, projectFlag);
    const payload = await buildPayload(parsed, api, projectId, true);
    printJson(await api.createIssue(projectId, payload));
    return;
  }

  if (issueCmd === "update") {
    for (const flag of ["name", "description", "description-file"]) {
      if (positional.length > 1 && parsed.values[flag] !== undefined) throw new CliError(`--${flag} takes one issue; it would overwrite all ${positional.length}`, 2);
    }
    const issues = await resolveIssues(api, positional, projectFlag);
    await updateIssues(api, issues, (projectId) => buildPayload(parsed, api, projectId), json);
    return;
  }

  if (issueCmd === "state") {
    const issues = await resolveIssues(api, positional.slice(0, -1), projectFlag);
    await updateIssues(api, issues, async (projectId) => ({ state: (await pickState(api, projectId, positional.at(-1))) ?? "" }), json);
    return;
  }

  if (issueCmd === "comment") {
    const [issue, text] = positional;
    const path = getFlag(parsed, "--file");
    if ((text === undefined) === (path === undefined)) throw new CliError("issues comment needs either TEXT or --file", 2);
    const markdown = text ?? await readTextFile(path ?? "");
    if (!markdown.trim()) throw new CliError("Refusing to post an empty comment.", 2);

    const [{ id: issueId, label, projectId }] = await resolveIssues(api, [issue], projectFlag);
    const comment = await api.createIssueComment(projectId, issueId, markdownToHtml(markdown));
    json ? printJson(comment as JsonValue) : print(`commented on ${label} id=${comment.id}`);
    return;
  }

  if (issueCmd === "comments") {
    const [{ id: issueId, projectId }] = await resolveIssues(api, positional, projectFlag);
    const comments = await api.issueComments(projectId, issueId);
    comments.sort(byCreatedAt);
    if (json) {
      printJson(comments as JsonValue);
      return;
    }
    if (comments.length === 0) return;
    const names = new Map((await api.allMembers()).map(flattenMember).map((member) => [member.id, member.display_name]));
    print(comments
      .map((comment) => `${shortTime(comment.created_at)}  ${names.get(comment.actor) ?? comment.actor ?? ""}\n${htmlToText(comment.comment_html ?? "")}`)
      .join("\n\n"));
    return;
  }

  if (issueCmd === "history") {
    const [{ id: issueId, projectId }] = await resolveIssues(api, positional, projectFlag);
    // Plane leaves comments out of the activity feed, so they are merged in.
    const [activities, comments] = await Promise.all([api.issueActivities(projectId, issueId), api.issueComments(projectId, issueId)]);
    const events: (IssueActivity | IssueComment)[] = [...activities, ...comments].sort(byCreatedAt);
    if (json) {
      printJson(events as JsonValue);
      return;
    }
    const names = new Map((await api.allMembers()).map(flattenMember).map((member) => [member.id, member.display_name]));
    for (const event of events) {
      const what = "comment_html" in event
        ? `commented:\n${htmlToText(event.comment_html ?? "").replace(/^(?=.)/gm, "    ")}`
        : describeActivity(event);
      print(`${shortTime(event.created_at)}  ${names.get(event.actor) ?? event.actor ?? ""}  ${what}`);
    }
    return;
  }

  if (issueCmd === "attach") {
    const [issue, filePath] = positional;
    const [{ id: issueId, projectId }] = await resolveIssues(api, [issue], projectFlag);

    const file = Bun.file(filePath);
    if (!(await file.exists())) throw new CliError(`File not found: ${filePath}`);
    if (file.size === 0) throw new CliError(`Refusing to attach empty file: ${filePath}`);

    const name = filePath.split("/").pop() ?? filePath;
    // Plane rejects an empty MIME type with 400 "Invalid file type", so always send one.
    const type = (getFlag(parsed, "--type") ?? file.type.split(";")[0].trim()) || "application/octet-stream";

    const created = await api.createIssueAttachment(projectId, issueId, { name, type, size: file.size });
    await uploadToBucket(created.upload_data, file, name);

    const assetId = created.asset_id ?? String(created.attachment?.id ?? "");
    if (!assetId) throw new CliError("Attachment API returned no asset id; upload not confirmed.");
    await api.completeIssueAttachment(projectId, issueId, assetId);

    json ? printJson((created.attachment ?? { asset_id: created.asset_id }) as JsonValue) : print(`attached ${name} (${type}, ${file.size} bytes) id=${assetId}`);
    return;
  }

  if (issueCmd === "attachments") {
    const dir = getFlag(parsed, "--download");
    if (dir === "") throw new CliError("--download must not be empty", 2);
    const [{ id: issueId, projectId }] = await resolveIssues(api, positional, projectFlag);

    const attachments = results<Attachment>(await api.issueAttachments(projectId, issueId));
    const paths = dir ? await downloadAttachments(api, projectId, issueId, attachments, dir) : undefined;

    json
      ? printJson(attachments.map((attachment, index) => (paths ? { ...attachment, path: paths[index] } : attachment)) as JsonValue)
      : printAttachments(attachments, paths);
    return;
  }

  if (issueCmd === "delete") {
    const [picked] = await resolveIssues(api, positional, projectFlag);
    const ok = await confirm(`delete issues ${picked.label} (project=${projectFlag ?? picked.projectId})?`);
    if (!ok) throw new CliError("Aborted.");
    printJson(await api.deleteIssue(picked.projectId, picked.id));
    return;
  }

  throw new CliError(`Unknown issues command: ${issueCmd}\n\n${usage()}`);
}

function run(): void {
  main().catch((error) => {
    if (error instanceof CliError) {
      printError(error.message);
      process.exit(error.exitCode);
    }
    console.error(error);
    process.exit(1);
  });
}

if (import.meta.main) {
  run();
}

export { parseNumber, issueLabel };
export { pickProject, pickState, pickIssue, buildPayload, Plane };
export type { ParsedCliArgs, Issue, State, Project, Member };
