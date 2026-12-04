// Shared helpers for plane.ts and telegram.ts: env access, JSON types, HTML escaping.

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

// Reads name from env, falling back to defaultValue. Callers throw their own error type
// when a required value comes back undefined.
export function env(name: string, defaultValue?: string): string | undefined {
  return process.env[name] ?? defaultValue;
}

// Escapes all five HTML specials — safe for both text nodes and double-quoted attribute values.
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}
