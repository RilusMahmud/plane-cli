#!/usr/bin/env bun

import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { env, escapeHtml as escapeHtmlShared } from "./shared.ts";
import type { JsonObject } from "./shared.ts";

export type SendOptions = {
  token?: string;
  chatId?: string | number;
  parseMode?: "HTML" | "MarkdownV2" | "Markdown";
  silent?: boolean;
  maxRetries?: number;
};

export class TelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramError";
  }
}

// Telegram caps message text at 4096 chars after entity parsing; leave headroom for tags.
export const CHUNK_LIMIT = 4000;
const PER_CHAT_DELAY_MS = 1100;

const FLAG_OPTIONS = {
  chat: { type: "string" },
  title: { type: "string" },
  plain: { type: "boolean" },
  silent: { type: "boolean" },
  updates: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

function envOrThrow(name: string, defaultValue?: string, required = false): string {
  const value = env(name, defaultValue);
  if (required && !value) throw new TelegramError(`Missing ${name}. Set it in env or .env.`);
  return value ?? "";
}

async function api(
  token: string,
  method: string,
  payload: JsonObject,
): Promise<{ status: number; body: JsonObject }> {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await response.json().catch(() => ({}))) as JsonObject;
  return { status: response.status, body };
}

export async function sendMessage(text: string, options: SendOptions = {}): Promise<void> {
  const token = options.token ?? envOrThrow("TELEGRAM_BOT_TOKEN", undefined, true);
  const chatId = options.chatId ?? envOrThrow("TELEGRAM_CHAT_ID", undefined, true);
  const maxRetries = options.maxRetries ?? 3;
  const payload: JsonObject = {
    chat_id: chatId,
    text,
    link_preview_options: { is_disabled: true },
    disable_notification: options.silent ?? false,
  };
  if (options.parseMode) payload.parse_mode = options.parseMode;

  for (let attempt = 0; ; attempt++) {
    const { status, body } = await api(token, "sendMessage", payload);
    if (body.ok) return;
    const description = String(body.description ?? "unknown error");
    const parameters = body.parameters as JsonObject | undefined;
    if (status === 429 && typeof parameters?.retry_after === "number" && attempt < maxRetries) {
      await sleep((parameters.retry_after + 1) * 1000);
      continue;
    }
    // A malformed entity rejects the whole message; degrade to readable plain text
    // (strip tags, unescape entities) so the report lands without tag soup.
    if (status === 400 && payload.parse_mode && /parse|entit|tag/i.test(description)) {
      delete payload.parse_mode;
      payload.text = String(payload.text)
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#x27;/g, "'")
        .replace(/&amp;/g, "&");
      continue;
    }
    throw new TelegramError(`sendMessage failed (HTTP ${status}): ${description}`);
  }
}

// Quote-aware: markdownToHtml output feeds both text nodes and href attributes.
export function escapeHtml(text: string): string {
  return escapeHtmlShared(text);
}

function visibleLength(text: string): number {
  return text.replace(/&(?:amp|lt|gt);/g, " ").length;
}

function renderTable(rows: string[]): string {
  const cells = rows
    .map((row) => row.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim()))
    .filter((row) => !row.every((cell) => /^:?-{2,}:?$/.test(cell)));
  const widths: number[] = [];
  for (const row of cells) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, visibleLength(cell));
    });
  }
  return cells
    .map((row) =>
      row
        .map((cell, index) => cell + " ".repeat((widths[index] ?? 0) - visibleLength(cell)))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function renderInline(line: string): string {
  const heading = /^#{1,6}\s+(.*)$/.exec(line);
  const body = heading ? heading[1] ?? "" : line;
  const codes: string[] = [];
  const rendered = body
    .replace(/`([^`]+)`/g, (_, code: string) => {
      codes.push(`<code>${code}</code>`);
      return `\u0000${codes.length - 1}\u0000`;
    })
    .replace(/\*\*(?!\s)([^*]+?)(?<!\s)\*\*/g, "<b>$1</b>")
    // One level of balanced parens inside the URL, so wiki-style links survive.
    .replace(/\[([^\]]+)\]\((https?:[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g, '<a href="$2">$1</a>')
    .replace(/\u0000(\d+)\u0000/g, (_, index: string) => codes[Number(index)] ?? "");
  return heading ? `<b>${rendered}</b>` : rendered;
}

export function markdownToHtml(markdown: string): string {
  // NUL would collide with the code-span placeholder sentinel; strip it first.
  const lines = escapeHtml(markdown.replaceAll("\u0000", "").replaceAll("\r\n", "\n")).split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trimStart().startsWith("```")) {
      const fence: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) {
        fence.push(lines[i] ?? "");
        i++;
      }
      i++;
      blocks.push(`<pre>${fence.join("\n")}</pre>`);
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      const rows: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trimStart().startsWith("|")) {
        rows.push((lines[i] ?? "").trim());
        i++;
      }
      blocks.push(`<pre>${renderTable(rows)}</pre>`);
      continue;
    }
    blocks.push(renderInline(line));
    i++;
  }
  return blocks.join("\n");
}

function safeCut(text: string, index: number): number {
  let cut = Math.min(index, text.length);
  while (cut > 0) {
    const head = text.slice(0, cut);
    const tag = head.lastIndexOf("<");
    if (tag !== -1 && !head.includes(">", tag)) {
      cut = tag;
      continue;
    }
    const entity = head.lastIndexOf("&");
    if (entity !== -1 && cut - entity <= 10 && !head.includes(";", entity)) {
      cut = entity;
      continue;
    }
    break;
  }
  return cut;
}

function openTags(html: string): string[] {
  const stack: string[] = [];
  for (const match of html.matchAll(/<(\/?)[a-z]+[^>]*>/g)) {
    if (match[1]) stack.pop();
    else stack.push(match[0]);
  }
  return stack;
}

function closeTags(open: string[]): string {
  return open
    .map((tag) => `</${tag.slice(1).split(/[\s>]/)[0]}>`)
    .reverse()
    .join("");
}

export function splitHtml(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let end = safeCut(rest, limit);
    let next = end;
    const space = rest.lastIndexOf(" ", end - 1);
    if (space > 0 && space * 2 > end && safeCut(rest, space) === space) {
      end = space;
      next = space + 1;
    }
    let head = rest.slice(0, end);
    let closing = closeTags(openTags(head));
    while (end > 1 && head.length + closing.length > limit) {
      end = safeCut(rest, end - closing.length);
      next = end;
      head = rest.slice(0, end);
      closing = closeTags(openTags(head));
    }
    const remainder = end > 0 ? openTags(head).join("") + rest.slice(next) : rest;
    if (end <= 0 || remainder.length >= rest.length) {
      // Degenerate: a single tag (usually an <a> with a huge href) cannot fit in one chunk.
      // Degrade it to plain text instead of cutting mid-tag or dropping the content.
      const tagEnd = rest.indexOf(">");
      if (rest.startsWith("<") && tagEnd !== -1) {
        const name = rest.slice(1).split(/[\s>]/)[0] ?? "";
        const href = /href="([^"]*)"/.exec(rest)?.[1];
        const afterTag = rest.slice(tagEnd + 1).replace(`</${name}>`, "");
        const label = href
          ? `${href} `.replace(/&amp;/g, "&") + afterTag
          : afterTag;
        rest = label;
        continue;
      }
      parts.push(rest.slice(0, limit));
      rest = rest.slice(limit);
      continue;
    }
    parts.push(head + closing);
    rest = remainder;
  }
  if (rest) parts.push(rest);
  return parts;
}

export function chunkText(text: string, limit = CHUNK_LIMIT): string[] {
  const segments = text.split(/(<pre>[\s\S]*?<\/pre>)/).filter((segment) => segment !== "");
  const chunks: string[] = [];
  let current = "";
  let trailingBlank = false;

  const push = (piece: string) => {
    for (const part of splitHtml(piece, limit)) {
      if (current && current.length + part.length + 1 > limit) {
        chunks.push(current);
        current = part;
      } else {
        current = current ? `${current}\n${part}` : part;
      }
    }
  };

  for (const segment of segments) {
    if (segment.startsWith("<pre>") && segment.length <= limit) {
      push(segment.replace(/\n$/, ""));
      trailingBlank = false;
      continue;
    }
    const isPre = segment.startsWith("<pre>");
    if (isPre) {
      const inner = segment.slice(5, -6);
      for (const line of inner.split("\n")) {
        // An oversized <pre> is split by line and each chunk re-wrapped to keep tags balanced.
        push(`<pre>${line}</pre>`);
      }
      trailingBlank = false;
      continue;
    }
    // Blank lines around block boundaries: collapse runs to a single blank line —
    // push()-joining every empty string doubled the spacing around <pre> blocks.
    for (const line of segment.split("\n")) {
      if (line === "") {
        if (!trailingBlank) push("");
        trailingBlank = true;
        continue;
      }
      trailingBlank = false;
      push(line);
    }
  }
  if (current) chunks.push(current);
  // Merge adjacent single-line <pre> wrappers created by the oversized-pre split.
  return chunks.map((chunk) => chunk.replaceAll("</pre>\n<pre>", "\n"));
}

export async function sendReport(
  markdown: string,
  options: SendOptions & { title?: string; plain?: boolean } = {},
): Promise<void> {
  let text = options.plain ? markdown : markdownToHtml(markdown);
  const title = options.title
    ? options.plain
      ? options.title
      : `<b>${escapeHtml(options.title)}</b>`
    : "";
  if (title) text = `${title}\n\n${text}`;
  const pieces = options.plain ? splitPlain(text) : chunkText(text);
  for (let index = 0; index < pieces.length; index++) {
    if (index > 0) await sleep(PER_CHAT_DELAY_MS);
    await sendMessage(pieces[index] ?? "", {
      ...options,
      parseMode: options.plain ? undefined : "HTML",
    });
  }
}

function splitPlain(text: string, limit = CHUNK_LIMIT): string[] {
  const chunks: string[] = [];
  let current = "";
  const push = (piece: string) => {
    if (current && current.length + piece.length + 1 > limit) {
      chunks.push(current);
      current = piece;
    } else {
      current = current ? `${current}\n${piece}` : piece;
    }
  };
  for (const line of text.split("\n")) {
    if (line.length <= limit) {
      push(line);
      continue;
    }
    for (let start = 0; start < line.length; start += limit) {
      push(line.slice(start, start + limit));
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function listUpdates(): Promise<void> {
  const token = envOrThrow("TELEGRAM_BOT_TOKEN", undefined, true);
  const { status, body } = await api(token, "getUpdates", {});
  if (!body.ok) {
    throw new TelegramError(`getUpdates failed (HTTP ${status}): ${body.description ?? "unknown error"}`);
  }
  const chats = new Map<string, JsonObject>();
  for (const update of (body.result as JsonObject[]) ?? []) {
    for (const key of ["message", "edited_message", "channel_post", "my_chat_member"]) {
      const chat = (update[key] as JsonObject | undefined)?.chat as JsonObject | undefined;
      if (chat?.id != null) chats.set(String(chat.id), chat);
    }
  }
  if (chats.size === 0) {
    console.log("No updates. Send a message to the bot (or add it to a group), then retry.");
    return;
  }
  for (const chat of chats.values()) {
    const label = chat.title ?? chat.username ?? [chat.first_name, chat.last_name].filter(Boolean).join(" ");
    console.log(`${chat.id}\t${chat.type}\t${label ?? ""}`);
  }
}

function printHelp(): void {
  console.log(`Usage: bun telegram.ts [options] [text]

Sends a message (Markdown rendered to Telegram HTML) to a Telegram chat.
Reads stdin when no text argument is given, so reports can be piped in:
  bun plane.ts issues list --project SALES | bun telegram.ts --title "Plane digest"

Options:
  --chat <id>    Target chat id (default: $TELEGRAM_CHAT_ID)
  --title <s>    Bold title line prepended to the message
  --plain        Send as-is, no Markdown-to-HTML rendering
  --silent       Deliver without a notification sound
  --updates      List chat ids seen by the bot (getUpdates) and exit
  -h, --help     Show this help

Env: TELEGRAM_BOT_TOKEN (required), TELEGRAM_CHAT_ID (default target).`);
}

function normalizeArgs(args: string[]): string[] {
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    const next = args[index + 1];
    if (arg === "--chat" && next && /^-\d+$/.test(next)) {
      normalized.push(`--chat=${next}`);
      index++;
      continue;
    }
    normalized.push(arg);
  }
  return normalized;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: normalizeArgs(process.argv.slice(2)),
    options: FLAG_OPTIONS,
    allowPositionals: true,
  });
  if (values.help) {
    printHelp();
    return;
  }
  if (values.updates) {
    await listUpdates();
    return;
  }
  let text = positionals.join(" ").trim();
  if (!text || text === "-") {
    text = (await Bun.stdin.text()).trim();
  }
  if (!text) {
    printHelp();
    throw new TelegramError("Nothing to send: pass text as an argument or pipe it via stdin.");
  }
  await sendReport(text, {
    chatId: values.chat,
    title: values.title,
    plain: values.plain ?? false,
    silent: values.silent ?? false,
  });
  console.error("Sent.");
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
