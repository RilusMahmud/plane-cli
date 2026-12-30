// Text conversion between what people type and read (Markdown, plain text) and Plane's stored HTML.

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const BLOCK_TAG = / ?(<\/?(?:p|div|h[1-6]|ul|ol|li|blockquote|table|thead|tbody|tr|td|th|br|hr)\b[^>]*>) ?/gi;

// Raw HTML in the input is escaped, so pasted markup shows up as text instead of being rendered.
// The renderer keeps any link scheme, so links and images outside http(s), mailto and relative lose their target.
export function markdownToHtml(markdown: string): string {
  return Bun.markdown.html(markdown, { noHtmlBlocks: true, noHtmlSpans: true, autolinks: true })
    .replace(/(<(?:a|img)\b[^>]*?) (?:href|src)="([^"]*)"/gi, (match, before, target) => (isSafeTarget(target) ? match : before))
    .replace(/<ul>(?=\s*<li class="task-list-item">)/g, '<ul data-type="taskList">')
    .replace(TASK_ITEM, (_, checked) => `<li data-type="taskItem" data-checked="${Boolean(checked)}">`)
    .trim();
}

// The renderer's task item. Plane's editor keeps a task list only in its own form (data-type on the list and
// its items); given this one it shows an empty bullet above the checklist.
const TASK_ITEM = /<li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled( checked)?>/g;

// Browsers ignore whitespace and control characters inside a scheme, so they are dropped before the check.
function isSafeTarget(target: string): boolean {
  let decoded = decodeEntities(target);
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // A stray % is legal in a link; check it as written.
  }
  const compact = decoded.replace(/[\s\u0000-\u001f\u007f-\u009f]/g, "");
  // A browser knows more named entities than decodeEntities (&colon; is ":"), so one left before the path is refused.
  if (/^[^/?#]*&[a-z][a-z0-9]*;/i.test(compact)) return false;
  const scheme = /^([^/?#]*?):/.exec(compact)?.[1];
  return scheme === undefined || /^(?:https?|mailto)$/i.test(scheme);
}

// Drops control and bidi-override characters except newline and tab: ticket text comes from other people
// and could otherwise send escape sequences to the terminal.
export function stripControls(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

function decodeEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (match, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? match;
    const code = Number.parseInt(hex ?? dec, hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

// Readable text for a terminal: one line per block, "- " for list items, link targets kept, images marked.
export function htmlToText(html: string): string {
  const text = html
    .split(/(<pre\b[\s\S]*?<\/pre>)/i)
    .map((part, index) => (index % 2 ? part : part.replace(/\s+/g, " ").replace(BLOCK_TAG, "$1")))
    .join("")
    .replace(/<(?:img|image-component)\b[^>]*>/gi, "[image]")
    .replace(/<mention-component\b[^>]*>/gi, "@mention")
    .replace(/<a\b[^>]*?\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const shown = label.replace(/<[^>]+>/g, "");
      return shown === href || !shown ? href : `${shown} (${href})`;
    })
    .replace(/<\/p>(?=<\/(?:td|th|li)>)/gi, "")
    .replace(/<\/(?:td|th)>(?=<t[dh]\b)/gi, " | ")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(?:p|div|h[1-6]|ul|ol|li|blockquote|pre|table|tr)>|<br\b[^>]*>|<hr\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/[ \t]+$/gm, "")
    .replace(/\n+(?=- )/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
