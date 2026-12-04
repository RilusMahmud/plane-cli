#!/usr/bin/env bun

import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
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

type Member = {
  id?: string;
  display_name?: string;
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
};

type PickedIssue = {
  id: string;
  label: string;
};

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
  "issues list": { flags: ["project", "per-page", "cursor"], maxArgs: 0 },
  "issues mine": { flags: ["project", "assignee"], maxArgs: 0 },
  "issues search": { flags: ["project", "limit"], minArgs: 1, joinsPositionals: true },
  "issues get": { flags: ["project"], minArgs: 1, maxArgs: 1 },
  "issues create": { flags: ["project", "name", "description", "priority", "state", "assignee", "label", "start-date", "target-date"], maxArgs: 0 },
  "issues update": { flags: ["project", "name", "description", "priority", "state", "assignee", "label", "start-date", "target-date"], minArgs: 1, maxArgs: 1 },
  "issues state": { flags: ["project"], minArgs: 2, maxArgs: 2 },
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
  priority: { type: "string" },
  state: { type: "string" },
  assignee: { type: "string", multiple: true },
  label: { type: "string", multiple: true },
  "start-date": { type: "string" },
  "target-date": { type: "string" },
  "json-body": { type: "string" },
  type: { type: "string" },
  download: { type: "string" },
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
  process.stderr.write(`${message} [y/N] `);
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
  const keyMatch = /^[a-z0-9]+-(\d+)$/i.exec(value);
  const exact = found.filter((issue) => {
    const projectIdentifier = issue.project__identifier ?? issue.project_identifier;
    const ident = `${projectIdentifier}-${issue.sequence_id}`.toLowerCase();
    if (lowered === ident || value === String(issue.sequence_id)) return true;
    return !projectIdentifier && keyMatch?.[1] === String(issue.sequence_id);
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

  if (hasValue(args, "--description")) {
    payload.description_html = textToHtml(description ?? "");
    payload.description_stripped = description ?? "";
  }

  if (priority !== undefined) {
    if (!priority) throw new CliError("--priority must be one of: urgent, high, medium, low, none", 2);
    if (!PRIORITIES.has(priority)) throw new CliError("--priority must be one of: urgent, high, medium, low, none", 2);
    payload.priority = priority;
  }

  if (state !== undefined) payload.state = (await pickState(api, projectId, state)) ?? "";
  if (assignees !== undefined) payload.assignees = rejectEmpty(assignees, "--assignee");
  if (labels !== undefined) payload.labels = rejectEmpty(labels, "--label");
  if (startDate !== undefined) payload.start_date = startDate;
  if (targetDate !== undefined) payload.target_date = targetDate;

  if (Object.keys(payload).length === 0) throw new CliError("No fields to send.", 2);
  return payload;
}

function printJson(data: JsonValue): void {
  console.log(JSON.stringify(data, null, 2));
}

function printProjects(data: PlaneList<Project>): void {
  for (const project of results<Project>(data)) {
    console.log(`${String(project.identifier ?? "").padEnd(10)} ${project.id}  ${project.name}`);
  }
  if (data.next_page_results) console.error(`next_cursor=${data.next_cursor}`);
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
    console.log(`${String(member.display_name ?? "").padEnd(20)} ${member.id}  ${member.email ?? ""}`);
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
    console.log(
      `${ident.padEnd(12)} ${issue.id}  ${stateName(issue.state).padEnd(16)} ${String(issue.priority ?? "").padEnd(7)} ${issue.name}`,
    );
  }
  if (data.next_page_results) console.error(`next_cursor=${data.next_cursor}`);
}

function printStates(data: PlaneList<State>): void {
  for (const state of results<State>(data)) {
    console.log(`${String(state.name ?? "").padEnd(20)} ${state.id}  ${state.group ?? ""}`);
  }
}

function printAttachments(attachments: Attachment[], paths?: string[]): void {
  attachments.forEach((attachment, index) => {
    const { name, size, type } = attachment.attributes ?? {};
    console.log(`${attachment.id}  ${String(size ?? "").padStart(9)}  ${String(type ?? "").padEnd(24)} ${paths?.[index] ?? name ?? ""}`);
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
  plane [--json] issues mine [--project PROJECT] [--assignee USER_UUID]
  plane [--json] issues search QUERY [--project PROJECT] [--limit N]
  plane [--json] issues get ISSUE [--project PROJECT]
  plane [--json] issues create [--project PROJECT] --name NAME [fields]
  plane [--json] issues update ISSUE [--project PROJECT] [fields]
  plane [--json] issues state ISSUE STATE [--project PROJECT]
  plane [--json] issues attach ISSUE FILE [--project PROJECT] [--type MIME]
  plane [--json] issues attachments ISSUE [--project PROJECT] [--download DIR]
  plane [--json] issues delete ISSUE [--project PROJECT]
  plane [--json] issues key PROJECT-123
  plane [--json] issues advanced-search --json-body JSON

Fields:
  --description TEXT
  --priority urgent|high|medium|low|none
  --state STATE
  --assignee USER_UUID   repeatable
  --label LABEL_UUID     repeatable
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
    console.log(usage());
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
    if (data.next_page_results) console.error(`next_cursor=${data.next_cursor}`);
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
    const me = await api.me() as JsonObject;
    const assigneeId = getRepeatFlag(parsed, "--assignee")?.[0] ?? String(me.id ?? "");
    if (!assigneeId) throw new CliError("Could not resolve current user id. Pass --assignee USER_UUID.", 4);
    const projectValue = getFlag(parsed, "--project");
    const projectId = projectValue ? await pickProject(api, projectValue) : undefined;
    const data = await api.assignedIssues(assigneeId, {
      projectId,
      perPage: parseNumber(getFlag(parsed, "--per-page"), 100, "--per-page"),
    });
    json ? printJson(data as JsonValue) : printIssues(data);
    return;
  }

  const projectId = await pickProject(api, getFlag(parsed, "--project"));

  if (issueCmd === "list") {
    const data = await api.issues(
      projectId,
      parseNumber(getFlag(parsed, "--per-page"), 20, "--per-page"),
      getFlag(parsed, "--cursor"),
    );
    json ? printJson(data as JsonValue) : printIssues(data);
    return;
  }

  if (issueCmd === "search") {
    const query = positional.join(" ");
    const data = await api.searchIssues(query, projectId, parseNumber(getFlag(parsed, "--limit"), 10, "--limit"));
    json ? printJson(data as JsonValue) : printIssues(data);
    return;
  }

  if (issueCmd === "get") {
    const { id: issueId } = await pickIssue(api, projectId, positional[0]);
    printJson(await api.issueDetail(projectId, issueId));
    return;
  }

  if (issueCmd === "create") {
    const payload = await buildPayload(parsed, api, projectId, true);
    printJson(await api.createIssue(projectId, payload));
    return;
  }

  if (issueCmd === "update") {
    const { id: issueId } = await pickIssue(api, projectId, positional[0]);
    const payload = await buildPayload(parsed, api, projectId);
    printJson(await api.updateIssue(projectId, issueId, payload));
    return;
  }

  if (issueCmd === "state") {
    const [issue, state] = positional;
    const { id: issueId } = await pickIssue(api, projectId, issue);
    const stateId = await pickState(api, projectId, state);
    printJson(await api.updateIssue(projectId, issueId, { state: stateId ?? "" }));
    return;
  }

  if (issueCmd === "attach") {
    const [issue, filePath] = positional;
    const { id: issueId } = await pickIssue(api, projectId, issue);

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

    json ? printJson((created.attachment ?? { asset_id: created.asset_id }) as JsonValue) : console.log(`attached ${name} (${type}, ${file.size} bytes) id=${assetId}`);
    return;
  }

  if (issueCmd === "attachments") {
    const dir = getFlag(parsed, "--download");
    if (dir === "") throw new CliError("--download must not be empty", 2);
    const { id: issueId } = await pickIssue(api, projectId, positional[0]);

    const attachments = results<Attachment>(await api.issueAttachments(projectId, issueId));
    const paths = dir ? await downloadAttachments(api, projectId, issueId, attachments, dir) : undefined;

    json
      ? printJson(attachments.map((attachment, index) => (paths ? { ...attachment, path: paths[index] } : attachment)) as JsonValue)
      : printAttachments(attachments, paths);
    return;
  }

  if (issueCmd === "delete") {
    const picked = await pickIssue(api, projectId, positional[0]);
    const ok = await confirm(`delete issues ${picked.label} (project=${getFlag(parsed, "--project") ?? projectId})?`);
    if (!ok) throw new CliError("Aborted.");
    printJson(await api.deleteIssue(projectId, picked.id));
    return;
  }

  throw new CliError(`Unknown issues command: ${issueCmd}\n\n${usage()}`);
}

function run(): void {
  main().catch((error) => {
    if (error instanceof CliError) {
      console.error(error.message);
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
