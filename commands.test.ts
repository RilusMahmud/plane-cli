import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { htmlToText, markdownToHtml, stripControls } from "./format.ts";

// Runs the real CLI against a fake Plane server. cwd is a temp dir so bun never loads this repo's .env.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PROJECT = id(1);
const states = [
  { id: id(10), name: "Todo", group: "unstarted" },
  { id: id(11), name: "QA", group: "completed" },
  { id: id(12), name: "Done", group: "completed" },
];
const labels = [{ id: id(20), name: "BACKEND" }, { id: id(21), name: "FRONTEND" }];
const members = [
  { id: id(30), display_name: "jane", first_name: "Jane", last_name: "Doe", email: "jane@example.com" },
  { id: id(31), display_name: "janet", first_name: "Janet", last_name: "Roe", email: "janet@example.com" },
];
const issue = (n: number, state: number, label: number, member: number) => ({
  id: id(100 + n), sequence_id: n, name: n === 2 ? "Issue\u001b[2J 2" : `Issue ${n}`, project: PROJECT,
  state: states[state], labels: [labels[label]], assignees: [members[member]], description_html: "<p>Body &amp; more</p>",
});
const issues = [issue(1, 0, 0, 0), issue(2, 1, 1, 0), issue(3, 0, 1, 1)];

let writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
let failPatchFor = "";

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace("/api/v1/workspaces/demo/", "");
    const page = (results: unknown[]) => Response.json({ results, next_page_results: false });
    if (request.method !== "GET") {
      const body = (await request.json()) as Record<string, unknown>;
      if (failPatchFor && path.includes(failPatchFor)) return Response.json({ error: "nope" }, { status: 400 });
      writes.push({ method: request.method, path, body });
      return Response.json({ id: id(900), state: id(10), assignees: [], ...body });
    }
    if (url.pathname === "/api/v1/users/me/") return Response.json(members[0]);
    if (path === "projects/") return page([{ id: PROJECT, identifier: "DEMO", name: "Demo" }]);
    if (path === "members/") return page(members);
    if (path === `projects/${PROJECT}/`) return Response.json({ id: PROJECT, identifier: "DEMO" });
    if (path.endsWith("/states/")) return page(states);
    if (path.endsWith("/labels/")) return page(labels);
    if (path.endsWith("/comments/")) return page([
      { id: id(41), actor: id(31), created_at: "2026-01-02T10:00:00Z", comment_html: "<p>second</p>" },
      { id: id(40), actor: id(30), created_at: "2026-01-01T10:00:00Z", comment_html: "<p>first</p>" },
    ]);
    if (path.endsWith("/activities/")) return page([
      { actor: id(30), created_at: "2026-01-01T09:00:00Z", verb: "created", field: null, comment: "created the issue" },
      { actor: id(30), created_at: "2026-01-01T09:01:00Z", verb: "updated", field: "state", old_value: "Todo", new_value: "QA" },
      { actor: id(31), created_at: "2026-01-01T11:00:00Z", verb: "updated", field: "labels", old_value: "BACKEND", new_value: "" },
      { actor: id(31), created_at: "2026-01-01T11:01:00Z", verb: "updated", field: "description", old_value: "<p>a</p>", new_value: "<p>b</p>" },
      { actor: id(31), created_at: "2026-01-01T11:02:00Z", verb: "created", field: "attachment", new_value: `${PROJECT}/${"a".repeat(32)}-shot-1.png` },
      { actor: id(31), created_at: "2026-01-01T11:03:00Z", verb: "updated", field: "start_date", old_value: "", new_value: "2026-02-01" },
    ]);
    if (path.endsWith("/issue-attachments/")) return Response.json([]);
    if (path === `projects/${PROJECT}/work-items/`) {
      // Two pages, so a filter that reads only the first one is caught.
      return url.searchParams.get("cursor")
        ? page(issues.slice(2))
        : Response.json({ results: issues.slice(0, 2), next_page_results: true, next_cursor: "p2" });
    }
    if (path === "work-items/search/") return page([]);
    const found = issues.find((item) => path === `work-items/DEMO-${item.sequence_id}/` || path.endsWith(`/work-items/${item.id}/`));
    return found ? Response.json(found) : Response.json({ error: "missing" }, { status: 404 });
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  writes = [];
  failPatchFor = "";
});

async function plane(...args: string[]) {
  const child = Bun.spawn(["bun", join(import.meta.dir, "plane.ts"), ...args], {
    cwd: tmpdir(),
    env: { PATH: process.env.PATH, PLANE_BASE_URL: server.url.origin, PLANE_WORKSPACE: "demo", PLANE_API_TOKEN: "test" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

describe("issues list filters", () => {
  const keys = async (...args: string[]) => (await plane("issues", "list", "--project", "DEMO", ...args)).out.match(/DEMO-\d+/g) ?? [];

  test("filters by state, group, label and assignee across pages", async () => {
    expect(await keys("--state", "todo")).toEqual(["DEMO-1", "DEMO-3"]);
    expect(await keys("--state", "completed")).toEqual(["DEMO-2"]);
    expect(await keys("--open", "--label", "frontend")).toEqual(["DEMO-3"]);
    expect(await keys("--assignee", "me")).toEqual(["DEMO-1", "DEMO-2"]);
    expect(await keys("--all")).toHaveLength(3);
  });

  test("rejects paging flags next to a filter", async () => {
    expect((await plane("issues", "list", "--project", "DEMO", "--open", "--cursor", "x")).code).toBe(2);
  });
});

describe("bulk updates", () => {
  test("moves and assigns several keys without --project", async () => {
    const { out, code } = await plane("issues", "update", "DEMO-1", "demo-3", "--state", "QA", "--assignee", "Jane Doe");
    expect(code).toBe(0);
    expect(writes.map(({ path, body }) => [path, body])).toEqual(
      [101, 103].map((n) => [`projects/${PROJECT}/work-items/${id(n)}/`, { state: id(11), assignees: [id(30)] }]),
    );
    expect(out).toContain("DEMO-3 Issue 3  [QA]  jane");
  });

  test("writes nothing when any issue, name or argument is wrong", async () => {
    expect((await plane("issues", "state", "DEMO-1", "DEMO-99", "QA")).code).toBe(3);
    expect((await plane("issues", "state", "DEMO-1", "In", "Progress")).code).toBe(2);
    expect((await plane("issues", "update", "DEMO-1", "--assignee", "example.com")).code).toBe(3);
    expect((await plane("issues", "update", "DEMO-1", "--label", "nope")).err).toContain("BACKEND, FRONTEND");
    expect((await plane("issues", "update", "DEMO-1", "DEMO-2", "--description", "x")).code).toBe(2);
    expect(writes).toEqual([]);
  });

  test("a failed write is reported, the rest still run, exit is 1", async () => {
    failPatchFor = id(101);
    const { err, code } = await plane("issues", "state", "DEMO-1", "DEMO-2", "Done");
    expect(code).toBe(1);
    expect(err).toContain("FAILED DEMO-1");
    expect(writes).toHaveLength(1);
  });
});

describe("--description-file", () => {
  const file = join(tmpdir(), `plane-cli-description-${process.pid}.md`);

  test("sends Markdown as HTML on create and update", async () => {
    await Bun.write(file, "## Steps\n\n- one\n\n<b>raw</b>");
    const html = "<h2>Steps</h2>\n<ul>\n<li>one</li>\n</ul>\n<p>&lt;b&gt;raw&lt;/b&gt;</p>";
    expect((await plane("issues", "create", "--project", "DEMO", "--name", "N", "--description-file", file)).code).toBe(0);
    expect((await plane("issues", "update", "DEMO-1", "--description-file", file)).code).toBe(0);
    expect(writes.map(({ body }) => body.description_html)).toEqual([html, html]);
  });

  test("refuses --description next to it, several issues, a missing file and an empty file", async () => {
    expect((await plane("issues", "update", "DEMO-1", "--description", "x", "--description-file", file)).code).toBe(2);
    expect((await plane("issues", "update", "DEMO-1", "DEMO-2", "--description-file", file)).code).toBe(2);
    const missing = await plane("issues", "update", "DEMO-1", "--description-file", `${file}.missing`);
    expect([missing.code, missing.err]).toEqual([1, expect.stringContaining("File not found")]);
    await Bun.write(file, " \n");
    expect((await plane("issues", "update", "DEMO-1", "--description-file", file)).code).toBe(2);
    expect(writes).toEqual([]);
  });
});

describe("comments", () => {
  test("posts Markdown as HTML", async () => {
    expect((await plane("issues", "comment", "DEMO-1", "**ok** <b>")).code).toBe(0);
    expect(writes[0]).toEqual({
      method: "POST",
      path: `projects/${PROJECT}/work-items/${id(101)}/comments/`,
      body: { comment_html: "<p><strong>ok</strong> &lt;b&gt;</p>" },
    });
  });

  test("refuses empty text and text plus --file", async () => {
    expect((await plane("issues", "comment", "DEMO-1", " ")).code).toBe(2);
    expect((await plane("issues", "comment", "DEMO-1", "x", "--file", "y")).code).toBe(2);
    expect(writes).toEqual([]);
  });

  test("lists oldest first with author names", async () => {
    expect((await plane("issues", "comments", "DEMO-1")).out).toBe("2026-01-01 10:00  jane\nfirst\n\n2026-01-02 10:00  janet\nsecond\n");
  });
});

test("issues history merges comments into the activity feed in time order", async () => {
  expect((await plane("issues", "history", "DEMO-1")).out.trimEnd().split("\n")).toEqual([
    "2026-01-01 09:00  jane  created the issue",
    "2026-01-01 09:01  jane  state: Todo → QA",
    "2026-01-01 10:00  jane  commented:",
    "    first",
    "2026-01-01 11:00  janet  labels: removed BACKEND",
    "2026-01-01 11:01  janet  edited the description",
    "2026-01-01 11:02  janet  created attachment shot-1.png",
    "2026-01-01 11:03  janet  start date: none → 2026-02-01",
    "2026-01-02 10:00  janet  commented:",
    "    second",
  ]);
  expect(JSON.parse((await plane("--json", "issues", "history", "DEMO-1")).out)).toHaveLength(8);
});

test("issues get prints text by default and keeps JSON under --json", async () => {
  const { out } = await plane("issues", "get", "DEMO-1");
  expect(out).toStartWith("DEMO-1 Issue 1\nState: Todo |");
  expect(out).toContain("Body & more");
  expect(JSON.parse((await plane("--json", "issues", "get", "DEMO-1")).out).id).toBe(id(101));
});

test("text output drops terminal escapes from names and descriptions", async () => {
  expect((await plane("issues", "get", "DEMO-2")).out).toStartWith("DEMO-2 Issue[2J 2\n");
  expect((await plane("issues", "list", "--project", "DEMO")).out).not.toContain("\u001b");
  expect(stripControls(htmlToText("<p>a&#27;[31mb&#x9b;c</p>"))).toBe("a[31mbc");
});

test("delete prompt shows the name on one line without escapes, and n aborts", async () => {
  let screen = "";
  const child = Bun.spawn(["bun", join(import.meta.dir, "plane.ts"), "issues", "delete", "DEMO-2"], {
    cwd: tmpdir(),
    env: { PATH: process.env.PATH, PLANE_BASE_URL: server.url.origin, PLANE_WORKSPACE: "demo", PLANE_API_TOKEN: "test" },
    terminal: {
      data(terminal, chunk) {
        const answered = screen.includes("[y/N]");
        screen += new TextDecoder().decode(chunk);
        if (!answered && screen.includes("[y/N]")) terminal.write("n\n");
      },
    },
  });
  expect(await child.exited).toBe(1);
  expect(screen).toContain("delete issues DEMO-2 Issue[2J 2 (project=");
  expect(screen).not.toContain("\u001b[2J");
  expect(writes).toEqual([]);
});

test("markdownToHtml drops unsafe link targets and keeps normal ones", () => {
  for (const target of ["javascript:alert(1)", "JaVa&#x0A;script:x", "java%0Ascript:x", "data:text/html,x", "vbscript:x", "javascript&colon;alert(1)", "java&Tab;script:x"]) {
    expect(markdownToHtml(`[a](${target})`)).toBe("<p><a>a</a></p>");
  }
  expect(markdownToHtml("![i](data:text/html,x)")).not.toContain("data:");
  for (const target of ["https://x.test/a:b?c=%", "mailto:a@x.test", "/a:b", "#top"]) {
    expect(markdownToHtml(`[a](${target})`)).toContain(`href="${target}"`);
  }
});

test("markdownToHtml writes task lists the way Plane's editor stores them", () => {
  expect(markdownToHtml("- [ ] one\n- [x] two `c`")).toBe(
    '<ul data-type="taskList">\n<li data-type="taskItem" data-checked="false">one</li>\n<li data-type="taskItem" data-checked="true">two <code>c</code></li>\n</ul>',
  );
  expect(markdownToHtml("- plain\n- other")).toBe("<ul>\n<li>plain</li>\n<li>other</li>\n</ul>");
  expect(markdownToHtml('`<li class="task-list-item">`')).not.toContain("data-type");
});

test("htmlToText keeps lists, links, tables, code and image markers", () => {
  const html = markdownToHtml("# Title\n\nSee [docs](https://x.test/a)\n\n- one\n- two\n\n|a|b|\n|-|-|\n|1|2|\n\n```\nif x:\n  y\n```");
  expect(htmlToText(html)).toBe("Title\nSee docs (https://x.test/a)\n- one\n- two\n\na | b\n1 | 2\n\nif x:\n  y");
  expect(htmlToText('<ul><li class="x"><p>a &amp;lt; b</p></li></ul><image-component src="u"></image-component>')).toBe("- a &lt; b\n\n[image]");
});
