#!/usr/bin/env node
/*
 * OpenClaw iMessage channel backend: "imsg rpc" compatible JSON-RPC over stdio.
 *
 * Why this exists:
 * - OpenClaw's built-in iMessage channel is a legacy integration that spawns `imsg rpc`.
 * - We prefer a native AppleScript + SQLite implementation (no external `imsg` dependency).
 * - This script is used by setting `channels.imessage.cliPath` to this file path.
 *
 * Contract (subset of `imsg rpc`):
 * - JSON-RPC 2.0 over newline-delimited stdin/stdout
 * - Methods:
 *   - send
 *   - chats.list
 *   - watch.subscribe
 *   - watch.unsubscribe
 * - Notifications:
 *   - {"method":"message","params":{"message":{...}}}
 *
 * IMPORTANT:
 * - stdout must contain only JSON-RPC lines (except `rpc --help`).
 * - Log to stderr only.
 */

import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

const APPLE_EPOCH_OFFSET_MS = 978307200000n; // 2001-01-01 - 1970-01-01
const NS_PER_MS = 1_000_000n;
const NS_PER_S = 1_000_000_000n;
const DEFAULT_ACTION_TIMEOUT_MS = 30_000;
const ATTACHMENT_RETRY_LOOKBACK_NS = 120n * NS_PER_S;
const TAPBACK_KINDS = new Set(["love", "like", "dislike", "laugh", "emphasize", "question"]);
const TAPBACK_ALIASES = new Map([
  ["love", "love"],
  ["heart", "love"],
  ["❤", "love"],
  ["❤️", "love"],
  ["like", "like"],
  ["+1", "like"],
  ["thumbsup", "like"],
  ["👍", "like"],
  ["dislike", "dislike"],
  ["-1", "dislike"],
  ["thumbsdown", "dislike"],
  ["👎", "dislike"],
  ["laugh", "laugh"],
  ["haha", "laugh"],
  ["😂", "laugh"],
  ["🤣", "laugh"],
  ["emphasize", "emphasize"],
  ["!!", "emphasize"],
  ["‼", "emphasize"],
  ["‼️", "emphasize"],
  ["question", "question"],
  ["?", "question"],
  ["？", "question"],
  ["❓", "question"],
]);

function unixMsToAppleNs(unixMs) {
  return (unixMs - APPLE_EPOCH_OFFSET_MS) * NS_PER_MS;
}

function appleNsToUnixMs(appleNs) {
  return appleNs / NS_PER_MS + APPLE_EPOCH_OFFSET_MS;
}

function logErr(...args) {
  // stderr is safe; stdout is reserved for JSON-RPC framing.
  process.stderr.write(args.map(String).join(" ") + "\n");
}

function writeJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function writeResult(id, result) {
  writeJsonLine({ jsonrpc: "2.0", id, result });
}

function writeError(id, err, code = -32000) {
  const message = err instanceof Error ? err.message : String(err);
  const data = err instanceof Error && err.stack ? err.stack : undefined;
  writeJsonLine({ jsonrpc: "2.0", id, error: { code, message, data } });
}

function escapeAppleScriptString(str) {
  if (!str) return "";
  return String(str)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function printCliJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function parseCliFlags(argv) {
  const flags = new Map();
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? "");
    if (!arg.startsWith("--") || arg === "--") {
      positionals.push(arg);
      continue;
    }

    const eq = arg.indexOf("=");
    if (eq > 2) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }

    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next != null && !String(next).startsWith("--")) {
      flags.set(key, String(next));
      i++;
    } else {
      flags.set(key, true);
    }
  }

  return { flags, positionals };
}

function cliFlag(parsed, ...names) {
  for (const name of names) {
    if (parsed.flags.has(name)) return parsed.flags.get(name);
  }
  return undefined;
}

function cliStringFlag(parsed, ...names) {
  const value = cliFlag(parsed, ...names);
  if (value === undefined || value === true) return "";
  return String(value).trim();
}

function cliHasFlag(parsed, ...names) {
  return names.some((name) => parsed.flags.has(name));
}

function parseCliPartIndex(value) {
  if (value === undefined || value === true || value === "") return 0;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizeTapbackKind(value) {
  const cleaned = String(value ?? "").trim().toLowerCase().replace(/\ufe0f/g, "");
  if (!cleaned) return "";
  const alias = TAPBACK_ALIASES.get(cleaned);
  if (alias) return alias;
  return TAPBACK_KINDS.has(cleaned) ? cleaned : "";
}

function resolveCurrentScriptPath() {
  try {
    return decodeURIComponent(new URL(import.meta.url).pathname);
  } catch {
    return process.argv[1] || "";
  }
}

async function safeRealpath(p) {
  try {
    return await fs.realpath(p);
  } catch {
    return "";
  }
}

async function resolveExecutableFromPath(command) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return "";
  if (trimmed.includes("/")) {
    const resolved = path.resolve(expandTilde(trimmed));
    try {
      await fs.access(resolved);
      return resolved;
    } catch {
      return "";
    }
  }
  try {
    const { stdout } = await execFile("/usr/bin/env", ["which", trimmed], {
      timeout: 2_000,
      maxBuffer: 64 * 1024,
    });
    return stdout.trim().split(/\r?\n/)[0] || "";
  } catch {
    return "";
  }
}

async function resolveExternalImsgCli() {
  const candidates = [
    process.env.OPENCLAW_IMESSAGE_IMSG_CLI,
    process.env.IMSG_CLI,
    "/opt/homebrew/bin/imsg",
    "/usr/local/bin/imsg",
    "imsg",
  ].filter(Boolean);

  const current = await safeRealpath(resolveCurrentScriptPath());
  const seen = new Set();
  for (const candidate of candidates) {
    const resolved = await resolveExecutableFromPath(candidate);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    const real = await safeRealpath(resolved);
    if (current && real && real === current) continue;
    return resolved;
  }

  return "";
}

function parseLastJsonObject(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Keep scanning older JSONL lines.
    }
  }
  return null;
}

async function runExternalImsgJson(args, { timeoutMs = DEFAULT_ACTION_TIMEOUT_MS } = {}) {
  const cli = await resolveExternalImsgCli();
  if (!cli) throw new Error("No external imsg CLI found. Install/upgrade openclaw/imsg or configure BlueBubbles for reactions.");

  const finalArgs = args.includes("--json") ? [...args] : [...args, "--json"];
  const { stdout, stderr } = await execFile(cli, finalArgs, {
    timeout: timeoutMs,
    maxBuffer: 5 * 1024 * 1024,
  });
  const parsed = parseLastJsonObject(stdout);
  if (!parsed) {
    throw new Error(`External imsg returned non-JSON output: ${(stdout || stderr || "").trim()}`);
  }
  if (parsed.success === false) {
    throw new Error(typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : "External imsg action failed");
  }
  return parsed;
}

async function tryExternalImsgStatus() {
  const cli = await resolveExternalImsgCli();
  if (!cli) return { cli: "", payload: null, error: "No external imsg CLI found" };
  try {
    const { stdout, stderr } = await execFile(cli, ["status", "--json"], {
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const payload = parseLastJsonObject(stdout);
    if (!payload) {
      return { cli, payload: null, error: (stdout || stderr || "imsg status returned no JSON").trim() };
    }
    return { cli, payload, error: "" };
  } catch (err) {
    return { cli, payload: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function externalStatusAvailable(payload) {
  return Boolean(payload && payload.advanced_features === true && payload.v2_ready === true);
}

function normalizeCliFilePath(filePath) {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  const withoutFileScheme = raw.startsWith("file://") ? raw.slice("file://".length) : raw;
  const expanded = expandTilde(withoutFileScheme);
  return path.isAbsolute(expanded) ? expanded : path.resolve(process.cwd(), expanded);
}

function resolveBlueBubblesConfig(env = process.env) {
  const baseUrl = String(
    env.OPENCLAW_IMESSAGE_BLUEBUBBLES_URL ??
      env.BLUEBUBBLES_SERVER_URL ??
      env.BLUEBUBBLES_URL ??
      "",
  ).trim();
  const password = String(
    env.OPENCLAW_IMESSAGE_BLUEBUBBLES_PASSWORD ??
      env.BLUEBUBBLES_PASSWORD ??
      env.BLUEBUBBLES_SERVER_PASSWORD ??
      "",
  );
  if (!baseUrl) return null;
  return { baseUrl, password };
}

function buildBlueBubblesUrl(config, pathname) {
  const url = new URL(pathname, config.baseUrl.endsWith("/") ? config.baseUrl : `${config.baseUrl}/`);
  if (config.password) url.searchParams.set("password", config.password);
  return url;
}

async function blueBubblesJson(pathname, { method = "GET", body, timeoutMs = 10_000 } = {}) {
  const config = resolveBlueBubblesConfig();
  if (!config) throw new Error("BlueBubbles is not configured. Set OPENCLAW_IMESSAGE_BLUEBUBBLES_URL and OPENCLAW_IMESSAGE_BLUEBUBBLES_PASSWORD.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(buildBlueBubblesUrl(config, pathname), {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const detail =
        (parsed && typeof parsed.message === "string" && parsed.message) ||
        (parsed && typeof parsed.error === "string" && parsed.error) ||
        text.trim() ||
        `${res.status} ${res.statusText}`;
      throw new Error(`BlueBubbles request failed: ${detail}`);
    }
    return parsed ?? {};
  } finally {
    clearTimeout(timer);
  }
}

async function probeBlueBubblesStatus() {
  const config = resolveBlueBubblesConfig();
  if (!config) return { configured: false, available: false, error: "BlueBubbles is not configured" };
  try {
    const info = await blueBubblesJson("/api/v1/server/info", { timeoutMs: 3_000 });
    const data = info && typeof info === "object" && info.data && typeof info.data === "object" ? info.data : info;
    if (data && typeof data.private_api === "boolean" && data.private_api === false) {
      return { configured: true, available: false, privateApi: false, error: "BlueBubbles Private API is disabled" };
    }
    return { configured: true, available: true, privateApi: data?.private_api, error: "" };
  } catch (err) {
    return { configured: true, available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function sendBlueBubblesReaction({ chatGuid, messageId, reaction, partIndex = 0, remove = false }) {
  const kind = normalizeTapbackKind(reaction);
  if (!kind) {
    throw new Error("Unsupported iMessage tapback. Use love, like, dislike, laugh, emphasize, or question.");
  }
  const body = {
    chatGuid,
    selectedMessageGuid: messageId,
    reaction: remove ? `-${kind}` : kind,
    partIndex,
  };
  await blueBubblesJson("/api/v1/message/react", {
    method: "POST",
    body,
    timeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
  });
  return { success: true, ok: true, backend: "bluebubbles", reaction: kind, removed: Boolean(remove) };
}

function expandTilde(p) {
  if (!p) return p;
  if (p === "~") return process.env.HOME ?? p;
  if (p.startsWith("~/")) return `${process.env.HOME ?? ""}${p.slice(1)}`;
  return p;
}

function resolveMessagesAttachmentsDir(env = process.env) {
  const home = String(env.HOME ?? "").trim() || os.homedir();
  return path.join(home, "Library", "Messages", "Attachments");
}

function normalizeAttachmentPath(p) {
  if (!p) return "";
  let out = String(p);
  if (out.startsWith("file://")) out = out.slice("file://".length);
  out = expandTilde(out);

  out = out.trim();
  if (!out) return "";

  // Some rows store attachment paths relative to ~/Library/Messages/Attachments.
  // Make them absolute so OpenClaw can actually load the media.
  if (!path.isAbsolute(out)) {
    const home = String(process.env.HOME ?? "").trim() || os.homedir();
    const trimmed = out.replace(/^[.][/\\\\]/, "");
    if (trimmed.startsWith(`Library${path.sep}`) || trimmed.startsWith("Library/") || trimmed.startsWith("Library\\")) {
      out = path.join(home, trimmed);
    } else {
      const base = resolveMessagesAttachmentsDir();
      const resolved = path.resolve(base, trimmed);
      const basePrefix = base.endsWith(path.sep) ? base : base + path.sep;
      out = resolved.startsWith(basePrefix) ? resolved : resolved;
    }
  }

  return out;
}

function decodeSqlEscapes(s) {
  // Keep this in sync with SQL REPLACE calls.
  return String(s)
    .replaceAll("<<PIPE>>", "|")
    .replaceAll("<<LF>>", "\n")
    .replaceAll("<<CR>>", "\r");
}

function isLikelyTypedStreamMetadata(value) {
  const s = String(value || "").trim();
  if (!s) return true;
  const known = new Set([
    "streamtyped",
    "NSAttributedString",
    "NSObject",
    "NSString",
    "NSMutableString",
    "NSDictionary",
    "NSMutableDictionary",
    "NSNumber",
    "NSValue",
    "NSArray",
    "NSMutableArray",
  ]);
  if (known.has(s)) return true;
  if (s.startsWith("__kIM")) return true;
  if (/^[+*#~._-]$/.test(s)) return true;
  return false;
}

function isPlausibleAttributedBodyText(value) {
  const s = String(value || "").trim();
  if (!s || isLikelyTypedStreamMetadata(s)) return false;
  if (s.includes("�")) return false;
  if (!/[\p{L}\p{N}\p{Emoji_Presentation}\p{Extended_Pictographic}]/u.test(s)) return false;
  return true;
}

function decodeTypedStreamCString(buf, markerOffset) {
  if (!buf || markerOffset < 0) return "";
  const searchStart = markerOffset;
  const searchEnd = Math.min(buf.length, markerOffset + 256);

  // NeXT typedstream encodes the NSString payload as a C string marker (`+`),
  // followed by a byte length for the common short-message case, then UTF-8.
  // Example bytes around the payload: `NSString ... 2b 0e 41 72 65 ...`.
  for (let i = searchStart; i < searchEnd - 2; i++) {
    if (buf[i] !== 0x2b) continue; // '+' string marker
    const len = buf[i + 1];
    if (!len || len > 240 || i + 2 + len > buf.length) continue;
    const candidate = buf.subarray(i + 2, i + 2 + len).toString("utf8").trim();
    if (isPlausibleAttributedBodyText(candidate)) return candidate;
  }

  return "";
}

function extractPrintableTypedStreamText(buf, markerOffset) {
  if (!buf || markerOffset < 0) return "";
  const raw = buf.subarray(markerOffset).toString("utf8");
  const candidates = raw
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, "\n")
    .split(/\n+/g)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    if (isPlausibleAttributedBodyText(candidate)) return candidate;
  }
  return "";
}

function decodeAttributedBodyHex(hex) {
  const clean = String(hex || "").trim();
  if (!clean) return "";
  try {
    const buf = Buffer.from(clean, "hex");
    if (!buf.length) return "";

    const nsStringMarker = Buffer.from("NSString", "utf8");
    const marker = buf.indexOf(nsStringMarker);
    const start = marker >= 0 ? marker + nsStringMarker.length : 0;

    return decodeTypedStreamCString(buf, start) || extractPrintableTypedStreamText(buf, start);
  } catch {
    return "";
  }
}

function sanitizeInboundText(text, attachments) {
  const raw = text == null ? "" : String(text);
  if (!raw) return "";
  if (!attachments || attachments.length === 0) return raw;

  // iMessage stores attachments in the DB separately and often inserts U+FFFC
  // (OBJECT REPLACEMENT CHARACTER) into message.text as a placeholder.
  // If we forward that through, OpenClaw treats it as normal text and won't
  // fall back to <media:image>/<media:attachment> placeholders.
  return raw.replace(/\uFFFC/g, "").trim();
}

function inferMimeTypeFromPath(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".tif":
    case ".tiff":
      return "image/tiff";
    case ".heic":
      return "image/heic";
    case ".heif":
      return "image/heif";
    case ".svg":
      return "image/svg+xml";
    case ".mp4":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".m4v":
      return "video/x-m4v";
    case ".3gp":
      return "video/3gpp";
    case ".mp3":
      return "audio/mpeg";
    case ".m4a":
      return "audio/mp4";
    case ".wav":
      return "audio/wav";
    case ".aac":
      return "audio/aac";
    case ".caf":
      return "audio/x-caf";
    case ".aif":
    case ".aiff":
      return "audio/aiff";
    case ".opus":
      return "audio/opus";
    case ".amr":
      return "audio/amr";
    case ".pdf":
      return "application/pdf";
    case ".txt":
      return "text/plain";
    case ".rtf":
      return "application/rtf";
    case ".vcf":
      return "text/vcard";
    case ".json":
      return "application/json";
    case ".zip":
      return "application/zip";
    case ".doc":
      return "application/msword";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".xls":
      return "application/vnd.ms-excel";
    case ".xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".ppt":
      return "application/vnd.ms-powerpoint";
    case ".pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    default:
      return undefined;
  }
}

function mimeTypeFromUti(uti) {
  const value = String(uti || "").trim().toLowerCase();
  if (!value) return undefined;
  const exact = {
    "public.jpeg": "image/jpeg",
    "public.png": "image/png",
    "com.compuserve.gif": "image/gif",
    "public.tiff": "image/tiff",
    "public.heic": "image/heic",
    "public.heif": "image/heif",
    "public.mpeg-4": "video/mp4",
    "com.apple.quicktime-movie": "video/quicktime",
    "public.mp3": "audio/mpeg",
    "public.mpeg-4-audio": "audio/mp4",
    "com.apple.m4a-audio": "audio/mp4",
    "com.apple.coreaudio-format": "audio/x-caf",
    "com.adobe.pdf": "application/pdf",
    "public.plain-text": "text/plain",
    "public.rtf": "application/rtf",
    "public.vcard": "text/vcard",
    "public.zip-archive": "application/zip",
  };
  if (exact[value]) return exact[value];
  if (value.includes("heic")) return "image/heic";
  if (value.includes("heif")) return "image/heif";
  if (value.includes("jpeg") || value.includes("jpg")) return "image/jpeg";
  if (value.includes("png")) return "image/png";
  if (value.includes("quicktime")) return "video/quicktime";
  if (value.includes("audio")) return "audio/mp4";
  if (value.includes("movie") || value.includes("video")) return "video/mp4";
  if (value.includes("pdf")) return "application/pdf";
  return undefined;
}

function normalizeMimeType(mimeType, filePath, uti) {
  const trimmed = String(mimeType || "").trim();
  if (trimmed) return trimmed;
  const fromUti = mimeTypeFromUti(uti);
  if (fromUti) return fromUti;
  return inferMimeTypeFromPath(filePath);
}

function hasBytesPrefix(buf, bytes) {
  if (!buf || buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buf[i] !== bytes[i]) return false;
  return true;
}

function asciiSlice(buf, start, end) {
  if (!buf || buf.length < end) return "";
  return buf.subarray(start, end).toString("ascii");
}

function sniffMimeTypeFromHeader(buf) {
  if (!buf || buf.length < 4) return undefined;

  // JPEG
  if (hasBytesPrefix(buf, [0xff, 0xd8, 0xff])) return "image/jpeg";

  // PNG
  if (hasBytesPrefix(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";

  // GIF
  const gif = asciiSlice(buf, 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";

  // WebP (RIFF....WEBP)
  if (asciiSlice(buf, 0, 4) === "RIFF" && asciiSlice(buf, 8, 12) === "WEBP") return "image/webp";
  if (asciiSlice(buf, 0, 4) === "RIFF" && asciiSlice(buf, 8, 12) === "WAVE") return "audio/wav";

  // PDF
  if (asciiSlice(buf, 0, 4) === "%PDF") return "application/pdf";

  if (asciiSlice(buf, 0, 3) === "ID3") return "audio/mpeg";
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return "audio/mpeg";
  if (asciiSlice(buf, 0, 4) === "caff") return "audio/x-caf";
  if (asciiSlice(buf, 0, 4) === "FORM" && asciiSlice(buf, 8, 12) === "AIFF") return "audio/aiff";

  // ISO BMFF (HEIC/HEIF/MP4/QuickTime)
  if (asciiSlice(buf, 4, 8) === "ftyp") {
    const brand = asciiSlice(buf, 8, 12);
    const lower = brand.toLowerCase();
    if (["heic", "heix", "hevc", "hevx"].includes(lower)) return "image/heic";
    if (["mif1", "msf1", "heif"].includes(lower)) return "image/heif";
    if (lower === "qt  ") return "video/quicktime";
    if (["m4a ", "mp4a"].includes(lower)) return "audio/mp4";
    if (["isom", "iso2", "mp41", "mp42", "avc1", "dash"].includes(lower)) return "video/mp4";
  }

  // ZIP (sometimes used as a container)
  if (hasBytesPrefix(buf, [0x50, 0x4b, 0x03, 0x04])) return "application/zip";

  return undefined;
}

async function sniffMimeTypeFromFilePath(filePath) {
  const p = String(filePath || "").trim();
  if (!p) return undefined;
  try {
    const fh = await fs.open(p, "r");
    try {
      const buf = Buffer.alloc(64);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return sniffMimeTypeFromHeader(buf.subarray(0, bytesRead));
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

function safeFileNameFragment(value) {
  return String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function resolveLocalSkillPath(fileName) {
  try {
    const thisFile = decodeURIComponent(new URL(import.meta.url).pathname);
    return path.join(path.dirname(thisFile), fileName);
  } catch {
    return "";
  }
}

async function maybeConvertHeicToJpeg(inputPath, attachmentId) {
  const p = String(inputPath || "").trim();
  if (!p) return null;

  // Use OpenClaw state dir so the path is stable across restarts and can be safely shared with the agent.
  const inboxDir = path.join(resolveOpenclawStateDir(), "media", "inbox");
  const base = attachmentId ? `converted-${safeFileNameFragment(attachmentId)}` : `converted-${safeFileNameFragment(path.basename(p))}`;
  const outPath = path.join(inboxDir, `${base}.jpg`);

  try {
    const st = await fs.stat(outPath);
    if (st.isFile() && st.size > 0) return outPath;
  } catch {
    // Not present; fall through to convert.
  }

  try {
    await fs.mkdir(inboxDir, { recursive: true });
  } catch {
    // ignore
  }

  try {
    await execFile("/usr/bin/sips", ["-s", "format", "jpeg", p, "--out", outPath], { timeout: 30_000 });
    const st = await fs.stat(outPath);
    if (st.isFile() && st.size > 0) return outPath;
  } catch {
    // Fall through to alternate converters.
  }

  // Fallback 1: skill-bundled converter script (ImageMagick-based)
  const converterScript = resolveLocalSkillPath("convert-heic.sh");
  if (converterScript) {
    try {
      await execFile("/bin/bash", [converterScript, p, outPath, "85"], { timeout: 30_000 });
      const st = await fs.stat(outPath);
      if (st.isFile() && st.size > 0) return outPath;
    } catch {
      // Fall through to direct magick call.
    }
  }

  // Fallback 2: direct ImageMagick invocation if available in PATH.
  try {
    await execFile("/usr/bin/env", ["magick", "convert", p, "-quality", "85", outPath], { timeout: 30_000 });
    const st = await fs.stat(outPath);
    if (st.isFile() && st.size > 0) return outPath;
  } catch {
    // No converter available.
  }

  return null;
}

async function maybeConvertCafToM4a(inputPath, attachmentId) {
  const p = String(inputPath || "").trim();
  if (!p) return null;

  const inboxDir = path.join(resolveOpenclawStateDir(), "media", "inbox");
  const base = attachmentId ? `converted-${safeFileNameFragment(attachmentId)}` : `converted-${safeFileNameFragment(path.basename(p))}`;
  const outPath = path.join(inboxDir, `${base}.m4a`);

  try {
    const st = await fs.stat(outPath);
    if (st.isFile() && st.size > 0) return outPath;
  } catch {
    // Not present; fall through to convert.
  }

  try {
    await fs.mkdir(inboxDir, { recursive: true });
  } catch {
    // ignore
  }

  try {
    await execFile("/usr/bin/afconvert", ["-f", "m4af", "-d", "aac", p, outPath], { timeout: 30_000 });
    const st = await fs.stat(outPath);
    if (st.isFile() && st.size > 0) return outPath;
  } catch {
    // No converter available or the source is not a CAF audio payload.
  }

  return null;
}

function isTruthyEnv(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "y" || v === "on";
}

function parsePositiveIntEnv(name, fallback) {
  const raw = String(process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveOpenclawStateDir(env = process.env) {
  const override = String(env.OPENCLAW_STATE_DIR ?? env.CLAWDBOT_STATE_DIR ?? "").trim();
  if (override) return path.resolve(expandTilde(override));
  const home = String(env.HOME ?? "").trim() || os.homedir();
  return path.join(home, ".openclaw");
}

async function assertSafeOutboundFilePath(filePath) {
  if (!filePath) return;

  // Security hardening:
  // By default, only allow sending attachments that OpenClaw staged into its outbound media dir.
  // This prevents exfiltration of arbitrary local files if an attacker can trigger iMessage sends.
  // Escape hatch for trusted environments:
  //   OPENCLAW_IMESSAGE_ALLOW_ARBITRARY_FILES=1
  if (isTruthyEnv(process.env.OPENCLAW_IMESSAGE_ALLOW_ARBITRARY_FILES)) return;

  const stateDir = resolveOpenclawStateDir();
  const outboundDir = path.resolve(path.join(stateDir, "media", "outbound"));
  const resolvedFile = path.resolve(filePath);
  const outboundPrefix = outboundDir.endsWith(path.sep) ? outboundDir : outboundDir + path.sep;

  if (!resolvedFile.startsWith(outboundPrefix)) {
    throw new Error(
      `Refusing to send attachment outside OpenClaw outbound dir. file=${resolvedFile} outboundDir=${outboundDir} (set OPENCLAW_IMESSAGE_ALLOW_ARBITRARY_FILES=1 to override)`,
    );
  }

  // Realpath containment blocks symlink-based escapes via parent directories (not just the final file).
  let realOutboundDir;
  try {
    realOutboundDir = await fs.realpath(outboundDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Outbound dir not accessible: ${outboundDir} (${msg})`);
  }

  let realFile;
  try {
    realFile = await fs.realpath(resolvedFile);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Attachment not accessible: ${resolvedFile} (${msg})`);
  }

  const realOutboundPrefix = realOutboundDir.endsWith(path.sep) ? realOutboundDir : realOutboundDir + path.sep;
  if (!realFile.startsWith(realOutboundPrefix)) {
    throw new Error(
      `Refusing to send attachment outside OpenClaw outbound dir (realpath). file=${realFile} outboundDir=${realOutboundDir} (set OPENCLAW_IMESSAGE_ALLOW_ARBITRARY_FILES=1 to override)`,
    );
  }

  const lst = await fs.lstat(resolvedFile).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Attachment not accessible: ${resolvedFile} (${msg})`);
  });
  if (lst.isSymbolicLink()) throw new Error(`Refusing to send symlink attachment: ${resolvedFile}`);

  const st = await fs.stat(realFile).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Attachment not accessible: ${realFile} (${msg})`);
  });
  if (!st.isFile()) throw new Error(`Refusing to send non-file attachment: ${realFile}`);

  const maxBytesRaw = String(process.env.OPENCLAW_IMESSAGE_MAX_ATTACHMENT_BYTES ?? "").trim();
  if (maxBytesRaw) {
    const maxBytes = Number.parseInt(maxBytesRaw, 10);
    if (Number.isFinite(maxBytes) && maxBytes > 0 && st.size > maxBytes) {
      throw new Error(`Refusing to send attachment larger than ${maxBytes} bytes: ${realFile} (${st.size} bytes)`);
    }
  }
}

async function assertSafeActionFilePath(filePath) {
  if (!filePath) return;
  if (isTruthyEnv(process.env.OPENCLAW_IMESSAGE_ALLOW_ARBITRARY_FILES)) return;

  const resolvedFile = path.resolve(filePath);
  const stateDir = resolveOpenclawStateDir();
  const outboundDir = path.resolve(path.join(stateDir, "media", "outbound"));
  const tmpDir = path.resolve(os.tmpdir());
  const resolvedPrefix = (dir) => (dir.endsWith(path.sep) ? dir : dir + path.sep);
  const underOutbound = resolvedFile.startsWith(resolvedPrefix(outboundDir));
  const underTmp = resolvedFile.startsWith(resolvedPrefix(tmpDir));
  const hasOpenClawTempSegment = resolvedFile.split(path.sep).some((segment) => segment.startsWith("openclaw-imessage-"));

  if (!underOutbound && !(underTmp && hasOpenClawTempSegment)) {
    throw new Error(
      `Refusing to send action attachment outside OpenClaw media/temp roots. file=${resolvedFile} (set OPENCLAW_IMESSAGE_ALLOW_ARBITRARY_FILES=1 to override)`,
    );
  }

  const lst = await fs.lstat(resolvedFile).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Attachment not accessible: ${resolvedFile} (${msg})`);
  });
  if (lst.isSymbolicLink()) throw new Error(`Refusing to send symlink attachment: ${resolvedFile}`);

  const st = await fs.stat(resolvedFile).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Attachment not accessible: ${resolvedFile} (${msg})`);
  });
  if (!st.isFile()) throw new Error(`Refusing to send non-file attachment: ${resolvedFile}`);

  const maxBytesRaw = String(process.env.OPENCLAW_IMESSAGE_MAX_ATTACHMENT_BYTES ?? "").trim();
  if (maxBytesRaw) {
    const maxBytes = Number.parseInt(maxBytesRaw, 10);
    if (Number.isFinite(maxBytes) && maxBytes > 0 && st.size > maxBytes) {
      throw new Error(`Refusing to send attachment larger than ${maxBytes} bytes: ${resolvedFile} (${st.size} bytes)`);
    }
  }
}

async function stageAttachmentForMessages(filePath) {
  // iMessage sending is handled by `imagent`, which is sandboxed and cannot read arbitrary paths
  // like ~/.openclaw/media/outbound. In practice, `imagent` can read user media folders like ~/Pictures,
  // and Messages will then copy the file into ~/Library/Messages/Attachments as part of the send.
  const p = String(filePath || "").trim();
  if (!p) return "";

  const resolved = path.resolve(p);
  const home = String(process.env.HOME ?? "").trim() || os.homedir();
  const stageDir = path.join(home, "Pictures", "OpenClawOutbound");
  const extRaw = path.extname(resolved) || "";
  const ext = extRaw && extRaw.length <= 12 ? extRaw : "";
  const rand = Math.random().toString(16).slice(2);
  const outName = `openclaw-${Date.now()}-${rand}${ext}`;
  const outPath = path.join(stageDir, outName);

  await fs.mkdir(stageDir, { recursive: true });
  await fs.copyFile(resolved, outPath);
  await fs.chmod(outPath, 0o600).catch(() => {});

  // Best-effort cleanup to avoid accumulating lots of staged copies.
  // Default: delete staged files older than 24 hours.
  try {
    const ttlHoursRaw = String(process.env.OPENCLAW_IMESSAGE_STAGE_TTL_HOURS ?? "").trim();
    const ttlHours = ttlHoursRaw ? Number.parseInt(ttlHoursRaw, 10) : 24;
    const ttlMs = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const now = Date.now();
    const entries = await fs.readdir(stageDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!ent.name.startsWith("openclaw-")) continue;
      const full = path.join(stageDir, ent.name);
      const st = await fs.stat(full).catch(() => null);
      if (!st || !st.isFile()) continue;
      if (now - st.mtimeMs > ttlMs) {
        await fs.unlink(full).catch(() => {});
      }
    }
  } catch {
    // ignore
  }

  return outPath;
}

function printRpcHelp() {
  process.stdout.write(`native-applescript (imsg rpc compatible)\n\n`);
  process.stdout.write(`Usage:\n  native-applescript.mjs rpc [--db <path>] [--help]\n\n`);
  process.stdout.write(`RPC methods:\n  send, chats.list, watch.subscribe, watch.unsubscribe\n`);
  process.stdout.write(`\nAction commands:\n`);
  process.stdout.write(`  status --json\n`);
  process.stdout.write(`  tapback --chat <chatGuid> --message <messageGuid> --kind <kind> [--remove] [--json]\n`);
  process.stdout.write(`  send-rich --chat <chatGuid> --text <text> [--file <path>] [--json]\n`);
  process.stdout.write(`  send-attachment --chat <chatGuid> --file <path> [--json]\n`);
}

function parseRpcArgs(argv) {
  let dbPath;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db" && argv[i + 1]) {
      dbPath = argv[i + 1];
      i++;
      continue;
    }
    // Accept legacy-ish flag name variants just in case.
    if ((a === "--db-path" || a === "--dbPath") && argv[i + 1]) {
      dbPath = argv[i + 1];
      i++;
      continue;
    }
  }
  dbPath = expandTilde(dbPath?.trim()) || `${process.env.HOME}/Library/Messages/chat.db`;
  return { dbPath };
}

async function sendViaAppleScript({ target, targetKind, service, text, filePath, dbPath }) {
  const escapedText = escapeAppleScriptString(text ?? "");
  const escapedTarget = escapeAppleScriptString(target);
  const escapedFile = filePath ? escapeAppleScriptString(filePath) : "";

  if (isTruthyEnv(process.env.OPENCLAW_IMESSAGE_DEBUG)) {
    const fileLabel = filePath ? path.basename(String(filePath)) : "";
    logErr(`[imessage-native] sendViaAppleScript targetKind=${targetKind} service=${String(service || "auto")} target=${target} file=${fileLabel}`);
  }

  const servicePref =
    String(service || "auto").toLowerCase() === "imessage"
      ? ["iMessage"]
      : String(service || "auto").toLowerCase() === "sms"
        ? ["SMS"]
        : ["iMessage", "SMS"];

  // For group targets, we can't reliably select service; try direct chat addressing.
  if (targetKind !== "handle") {
    const scriptParts = [];
    scriptParts.push(`tell application "Messages"`);
    scriptParts.push(`set theChat to chat id "${escapedTarget}"`);
    if (escapedText) scriptParts.push(`send "${escapedText}" to theChat`);
    if (escapedFile) {
      // AppleScript is noticeably more reliable with explicit alias coercion for attachments.
      scriptParts.push(`set theAttachment to POSIX file "${escapedFile}" as alias`);
      scriptParts.push(`send theAttachment to theChat`);
    }
    scriptParts.push(`end tell`);
    const script = scriptParts.join("\n");
    await execFile("/usr/bin/osascript", ["-e", script], { timeout: 15_000 });
    return;
  }

  // For handles, prefer iMessage then SMS (or forced).
  let lastErr = null;
  for (const serviceType of servicePref) {
    // Creating a text chat and sending to that chat is more reliable for attachments than
    // sending a file directly to a buddy (which can silently fail for some accounts).
    const scriptParts = [];
    scriptParts.push(`tell application "Messages"`);
    scriptParts.push(`set targetService to 1st service whose service type is ${serviceType}`);
    scriptParts.push(`set targetBuddy to buddy "${escapedTarget}" of targetService`);
    scriptParts.push(`set theChat to make new text chat with properties {participants:{targetBuddy}}`);
    scriptParts.push(`delay 0.1`);
    if (escapedText) scriptParts.push(`send "${escapedText}" to theChat`);
    if (escapedFile) {
      scriptParts.push(`delay 0.1`);
      scriptParts.push(`set theAttachment to POSIX file "${escapedFile}" as alias`);
      scriptParts.push(`send theAttachment to theChat`);
    }
    scriptParts.push(`end tell`);
    const script = scriptParts.join("\n");
    try {
      await execFile("/usr/bin/osascript", ["-e", script], { timeout: 30_000 });
      return;
    } catch (err) {
      lastErr = err;
    }
  }

  // Fallback: attempt buddy sends (text/file) without creating a chat.
  for (const serviceType of servicePref) {
    const scriptParts = [];
    scriptParts.push(`tell application "Messages"`);
    scriptParts.push(`set targetService to 1st service whose service type is ${serviceType}`);
    scriptParts.push(`set targetBuddy to buddy "${escapedTarget}" of targetService`);
    if (escapedText) scriptParts.push(`send "${escapedText}" to targetBuddy`);
    if (escapedFile) {
      scriptParts.push(`set theAttachment to POSIX file "${escapedFile}" as alias`);
      scriptParts.push(`send theAttachment to targetBuddy`);
    }
    scriptParts.push(`end tell`);
    const script = scriptParts.join("\n");
    try {
      await execFile("/usr/bin/osascript", ["-e", script], { timeout: 30_000 });
      return;
    } catch (err) {
      lastErr = err;
    }
  }

  // Fallback: try generic buddy send without picking a service.
  try {
    const scriptParts = [];
    scriptParts.push(`tell application "Messages"`);
    if (escapedText) scriptParts.push(`send "${escapedText}" to buddy "${escapedTarget}"`);
    if (escapedFile) {
      scriptParts.push(`set theAttachment to POSIX file "${escapedFile}" as alias`);
      scriptParts.push(`send theAttachment to buddy "${escapedTarget}"`);
    }
    scriptParts.push(`end tell`);
    const script = scriptParts.join("\n");
    await execFile("/usr/bin/osascript", ["-e", script], { timeout: 15_000 });
    return;
  } catch (err) {
    throw lastErr ?? err;
  }
}

function resolveSendTargetFromChatGuid(chatGuid, serviceOverride) {
  const raw = String(chatGuid || "").trim();
  const lower = raw.toLowerCase();
  const directPrefixes = [
    { prefix: "imessage;-;", service: "iMessage" },
    { prefix: "sms;-;", service: "SMS" },
    { prefix: "any;-;", service: serviceOverride || "auto" },
  ];
  for (const entry of directPrefixes) {
    if (lower.startsWith(entry.prefix)) {
      return {
        target: raw.slice(entry.prefix.length),
        targetKind: "handle",
        service: serviceOverride || entry.service,
      };
    }
  }
  if (looksLikeHandle(raw) && !looksLikeChatId(raw)) {
    return { target: raw, targetKind: "handle", service: serviceOverride || "auto" };
  }
  return { target: raw, targetKind: "chat", service: serviceOverride || "auto" };
}

function looksLikeChatId(value) {
  const v = String(value ?? "").trim();
  if (!v) return false;
  if (v.includes(";")) return true; // e.g. iMessage;+;chat123...
  if (v.startsWith("chat")) return true; // group chats often start with chat*
  return false;
}

function looksLikeHandle(value) {
  const v = String(value ?? "").trim();
  if (!v) return false;
  if (v.includes("@")) return true;
  // E.164 and other phone number-ish forms.
  return /^[+0-9][0-9 ()-]*$/.test(v);
}

function isOpenclawMediaPlaceholderText(text) {
  const t = String(text ?? "").trim().toLowerCase();
  return (
    t === "<media:image>" ||
    t === "<media:video>" ||
    t === "<media:audio>" ||
    t === "<media:attachment>" ||
    t === "<media:document>"
  );
}

function parseSendTarget(params) {
  if (params?.chat_id != null) return { kind: "chat_id", value: String(params.chat_id) };
  if (params?.chat_guid != null) return { kind: "chat_guid", value: String(params.chat_guid) };
  if (params?.chat_identifier != null) return { kind: "chat_identifier", value: String(params.chat_identifier) };
  if (params?.to != null) return { kind: "handle", value: String(params.to) };
  return null;
}

async function lookupChatTargetsFromRowId(dbPath, rowId) {
  const clean = String(rowId).replace(/[^0-9]/g, "");
  if (!clean) return null;
  const query = `SELECT guid, chat_identifier FROM chat WHERE ROWID = ${clean} LIMIT 1;`;
  const { stdout } = await execFile("/usr/bin/sqlite3", ["-separator", "|", dbPath, query], {
    timeout: 2_000,
    maxBuffer: 1024 * 1024,
  });
  const line = stdout.trim();
  if (!line) return null;
  const [guidRaw, identRaw] = line.split("|");
  const guid = String(guidRaw ?? "").trim() || null;
  const chatIdentifier = String(identRaw ?? "").trim() || null;
  return { guid, chat_identifier: chatIdentifier };
}

async function lookupMessageGuidFromRowId(dbPath, rowId) {
  const clean = String(rowId).replace(/[^0-9]/g, "");
  if (!clean) return "";
  const query = `SELECT guid FROM message WHERE ROWID = ${clean} LIMIT 1;`;
  const { stdout } = await execFile("/usr/bin/sqlite3", ["-separator", "|", dbPath, query], {
    timeout: 2_000,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

async function listChatsFromDb(dbPath, { limit = 1000 } = {}) {
  const cleanLimit = Number.isFinite(Number(limit))
    ? Math.max(1, Math.min(5000, Number.parseInt(String(limit), 10)))
    : 1000;
  const query = `
    SELECT
      chat.ROWID,
      REPLACE(COALESCE(chat.guid, ''), '|', '<<PIPE>>'),
      REPLACE(COALESCE(chat.chat_identifier, ''), '|', '<<PIPE>>'),
      REPLACE(COALESCE(chat.display_name, ''), '|', '<<PIPE>>'),
      COALESCE(chat.service_name, ''),
      COALESCE(chat.style, ''),
      COALESCE(MAX(message.date), 0)
    FROM chat
    LEFT JOIN chat_message_join ON chat.ROWID = chat_message_join.chat_id
    LEFT JOIN message ON chat_message_join.message_id = message.ROWID
    GROUP BY chat.ROWID
    ORDER BY COALESCE(MAX(message.date), 0) DESC, chat.ROWID DESC
    LIMIT ${cleanLimit};
  `.replace(/\s+/g, " ").trim();

  const { stdout } = await execFile("/usr/bin/sqlite3", ["-separator", "|", dbPath, query], {
    timeout: 5_000,
    maxBuffer: 5 * 1024 * 1024,
  });

  const chats = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("|");
      const id = Number.parseInt(parts[0] || "", 10);
      const guid = decodeSqlEscapes(parts[1] ?? "");
      const identifier = decodeSqlEscapes(parts[2] ?? "");
      const displayName = decodeSqlEscapes(parts[3] ?? "");
      const service = parts[4] || undefined;
      const style = Number.parseInt(parts[5] || "", 10);
      const latestDateNs = parts[6] || "";
      const group = isProbablyGroup({ chatIdentifier: identifier, displayName }) || style === 43;
      return {
        id: Number.isFinite(id) ? id : undefined,
        guid: guid || undefined,
        chat_guid: guid || undefined,
        identifier: identifier || guid || undefined,
        chat_identifier: identifier || undefined,
        displayName: displayName || undefined,
        display_name: displayName || undefined,
        name: displayName || identifier || guid || undefined,
        service,
        is_group: group,
        latest_date: latestDateNs || undefined,
      };
    });

  return { chats, count: chats.length };
}

function reactionEmojiFromAssociatedType(value) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return "";
  const base = n >= 3000 ? n - 1000 : n;
  const map = {
    2000: "❤️",
    2001: "👍",
    2002: "👎",
    2003: "😂",
    2004: "‼️",
    2005: "❓",
  };
  return map[base] || "";
}

function isTapbackAssociatedType(value) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n >= 2000 && n < 4000;
}

function isTapbackRemovalType(value) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n >= 3000 && n < 4000;
}

function attachmentKind(mimeType) {
  const mime = String(mimeType || "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf" || mime.startsWith("text/") || mime.includes("document") || mime.includes("spreadsheet") || mime.includes("presentation")) {
    return "document";
  }
  return "attachment";
}

function mediaPlaceholderForAttachments(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length === 0) return "";
  const kinds = list.map((att) => attachmentKind(att?.mime_type)).filter(Boolean);
  const first = kinds[0] || "attachment";
  const kind = kinds.every((k) => k === first) ? first : "attachment";
  return `<media:${kind}>`;
}

function buildPollQuery({ lastMessageTime, includeAttachments }) {
  const baseSelect = [
    "message.ROWID as message_id",
    "REPLACE(COALESCE(message.guid, ''), '|', '<<PIPE>>') as guid",
    "REPLACE(REPLACE(REPLACE(COALESCE(message.text, ''), CHAR(13), '<<CR>>'), CHAR(10), '<<LF>>'), '|', '<<PIPE>>') as text",
    "hex(message.attributedBody) as attributed_body_hex",
    "message.date",
    "message.is_from_me",
    "handle.id as sender",
    "chat.ROWID as chat_id",
    "REPLACE(COALESCE(chat.guid, ''), '|', '<<PIPE>>') as chat_guid",
    "REPLACE(chat.chat_identifier, '|', '<<PIPE>>') as chat_identifier",
    "REPLACE(COALESCE(chat.display_name, ''), '|', '<<PIPE>>') as display_name",
    "message.associated_message_type",
    "REPLACE(COALESCE(message.associated_message_guid, ''), '|', '<<PIPE>>') as associated_message_guid",
    "REPLACE(COALESCE(message.associated_message_emoji, ''), '|', '<<PIPE>>') as associated_message_emoji",
  ];

  const joins = [
    "FROM message",
    "LEFT JOIN handle ON message.handle_id = handle.ROWID",
    "LEFT JOIN chat_message_join ON message.ROWID = chat_message_join.message_id",
    "LEFT JOIN chat ON chat_message_join.chat_id = chat.ROWID",
  ];

  if (includeAttachments) {
    baseSelect.push("REPLACE(COALESCE(attachment.filename, ''), '|', '<<PIPE>>') as filename");
    baseSelect.push("COALESCE(attachment.mime_type, '') as mime_type");
    baseSelect.push("COALESCE(attachment.ROWID, '') as attachment_id");
    baseSelect.push("REPLACE(COALESCE(attachment.guid, ''), '|', '<<PIPE>>') as attachment_guid");
    baseSelect.push("REPLACE(COALESCE(attachment.transfer_name, ''), '|', '<<PIPE>>') as transfer_name");
    baseSelect.push("REPLACE(COALESCE(attachment.uti, ''), '|', '<<PIPE>>') as uti");
    baseSelect.push("COALESCE(attachment.total_bytes, '') as total_bytes");
    joins.push("LEFT JOIN message_attachment_join ON message.ROWID = message_attachment_join.message_id");
    joins.push("LEFT JOIN attachment ON message_attachment_join.attachment_id = attachment.ROWID");
  }

  const where = [
    `WHERE message.date > ${lastMessageTime.toString()}`,
    "AND message.is_from_me = 0",
    "AND message.cache_roomnames IS NULL",
  ];

  const orderBy = includeAttachments
    ? "ORDER BY message.date ASC, attachment.ROWID ASC"
    : "ORDER BY message.date ASC";

  const query = [
    `SELECT ${baseSelect.join(", ")}`,
    joins.join(" "),
    where.join(" "),
    orderBy,
    "LIMIT 500",
  ]
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  return query;
}

function isProbablyGroup({ chatIdentifier, displayName }) {
  const ident = (chatIdentifier ?? "").trim();
  const name = (displayName ?? "").trim();
  if (name) return true;
  if (!ident) return false;
  if (ident.startsWith("chat")) return true;
  return false;
}

function buildMessageObject(row, includeAttachments) {
  const messageId = row.message_id;
  const sanitizedText = sanitizeInboundText(row.text, row.attachments);
  const text = sanitizedText || mediaPlaceholderForAttachments(row.attachments);
  const dateNs = row.date_ns;
  const createdAtIso = row.created_at;

  const sender = row.sender;
  const chatId = row.chat_id;
  const guid = row.guid;
  const chatGuid = row.chat_guid;
  const chatIdentifier = row.chat_identifier;
  const displayName = row.display_name;

  const group = isProbablyGroup({ chatIdentifier, displayName });

  const msg = {
    id: messageId ? Number(messageId) : undefined,
    guid: guid || undefined,
    text,
    sender,
    chat_id: chatId ? Number(chatId) : undefined,
    chat_guid: chatGuid || undefined,
    chat_identifier: chatIdentifier,
    chat_name: displayName || undefined,
    is_group: group,
    is_from_me: false,
    created_at: createdAtIso,
    date: dateNs, // keep raw Apple epoch ns for debugging
  };

  if (row.is_tapback) {
    msg.is_tapback = true;
    msg.is_reaction = true;
    msg.is_reaction_add = row.is_reaction_add;
    msg.associated_message_type = row.associated_message_type_number;
    msg.associated_message_guid = row.associated_message_guid || undefined;
    msg.reacted_to_guid = row.associated_message_guid || undefined;
    msg.reaction_emoji = row.reaction_emoji || undefined;
  }

  if (includeAttachments) {
    msg.attachments = row.attachments;
  }

  return msg;
}

async function runRpcServer({ dbPath }) {
  let subscribed = false;
  // Default to true for compatibility: older gateway callers may omit params.attachments.
  let includeAttachments = true;
  let subscriptionId = null;
  let pollTimer = null;
  const debugPollLogs = isTruthyEnv(process.env.OPENCLAW_IMESSAGE_DEBUG);
  const notificationRetryAttempts = parsePositiveIntEnv("OPENCLAW_IMESSAGE_NOTIFY_RETRY_ATTEMPTS", 3);
  const notificationRetryIntervalMs = parsePositiveIntEnv("OPENCLAW_IMESSAGE_NOTIFY_RETRY_INTERVAL_MS", 10_000);
  const initialLookbackSeconds = BigInt(parsePositiveIntEnv("OPENCLAW_IMESSAGE_INITIAL_LOOKBACK_SECONDS", 60));
  const maxKnownMessageIds = parsePositiveIntEnv("OPENCLAW_IMESSAGE_SEEN_CACHE_SIZE", 2000);

  // Track date in Apple epoch ns (BigInt).
  // Persist lastMessageTime to disk so restarts don't miss messages.
  const STATE_FILE = path.join(os.homedir(), ".openclaw", "imessage-poll-state.json");
  const nowAppleNs = unixMsToAppleNs(BigInt(Date.now()));
  let lastMessageTime = nowAppleNs - initialLookbackSeconds * NS_PER_S;
  let restoredSeenMessageIds = [];
  try {
    const stateRaw = await fs.readFile(STATE_FILE, "utf8");
    const state = JSON.parse(stateRaw);
    const persistedIds = Array.isArray(state.seenMessageIds)
      ? state.seenMessageIds
      : Array.isArray(state.knownMessageIds)
        ? state.knownMessageIds
        : [];
    restoredSeenMessageIds = persistedIds.map((id) => String(id)).filter(Boolean).slice(-maxKnownMessageIds);
    if (state.lastMessageTime) {
      const saved = BigInt(state.lastMessageTime);
      // Use saved time if it's within last 24 hours, otherwise use the short startup lookback.
      if (saved > nowAppleNs - 86400n * NS_PER_S && saved < nowAppleNs) {
        lastMessageTime = saved;
        logErr(`[poll] restored lastMessageTime from state file: ${saved.toString()}`);
      }
    }
  } catch { /* no state file yet, use default */ }
  if (lastMessageTime < 0n) lastMessageTime = 0n;
  const knownMessageIds = new Set(restoredSeenMessageIds);
  const pendingNotifications = new Map();

  async function saveState() {
    try {
      await fs.writeFile(STATE_FILE, JSON.stringify({
        lastMessageTime: lastMessageTime.toString(),
        seenMessageIds: Array.from(knownMessageIds).slice(-maxKnownMessageIds),
        updatedAt: new Date().toISOString(),
      }));
    } catch (e) { logErr(`[poll] failed to save state: ${e}`); }
  }

  function pruneKnownMessageIds() {
    if (knownMessageIds.size <= maxKnownMessageIds) return;
    const keep = Array.from(knownMessageIds).slice(-Math.max(1, Math.floor(maxKnownMessageIds * 0.75)));
    knownMessageIds.clear();
    for (const id of keep) knownMessageIds.add(id);
  }

  function emitPendingNotification(messageId, force = false) {
    const pending = pendingNotifications.get(messageId);
    if (!pending) return;

    const now = Date.now();
    if (!force && now - pending.lastEmitAt < notificationRetryIntervalMs) return;
    if (pending.attempts >= notificationRetryAttempts) {
      pendingNotifications.delete(messageId);
      if (debugPollLogs) logErr(`[poll] notification retry exhausted for message_id=${messageId}`);
      return;
    }

    pending.attempts += 1;
    pending.lastEmitAt = now;
    if (debugPollLogs && pending.attempts > 1) {
      logErr(`[poll] re-emitting message_id=${messageId} attempt=${pending.attempts}/${notificationRetryAttempts}`);
    }
    writeJsonLine({ jsonrpc: "2.0", method: "message", params: { message: pending.message } });
  }

  function queuePendingNotification(messageId, message) {
    const existing = pendingNotifications.get(messageId);
    if (existing) {
      existing.message = message;
      return;
    }
    pendingNotifications.set(messageId, {
      message,
      attempts: 0,
      lastEmitAt: 0,
    });
    emitPendingNotification(messageId, true);
  }

  function reemitPendingNotifications() {
    for (const messageId of pendingNotifications.keys()) {
      emitPendingNotification(messageId, false);
    }
  }

  async function pollOnce() {
    if (!subscribed) return;
    reemitPendingNotifications();
    if (debugPollLogs) {
      logErr(`[poll] polling (lastMessageTime=${lastMessageTime.toString()})`);
    }

    const querySince =
      includeAttachments && lastMessageTime > ATTACHMENT_RETRY_LOOKBACK_NS
        ? lastMessageTime - ATTACHMENT_RETRY_LOOKBACK_NS
        : lastMessageTime;
    const query = buildPollQuery({ lastMessageTime: querySince, includeAttachments });
    let stdout = "";
    try {
      const res = await execFile(
        "/usr/bin/sqlite3",
        ["-separator", "|", dbPath, query],
        { timeout: 3_000, maxBuffer: 10 * 1024 * 1024 },
      );
      stdout = res.stdout ?? "";
    } catch (err) {
      // Report watch errors as notifications (matching imsg rpc convention).
      writeJsonLine({ jsonrpc: "2.0", method: "error", params: { error: String(err) } });
      return;
    }

    const trimmed = stdout.trim();
    if (!trimmed) return;

    const lines = trimmed.split("\n").filter(Boolean);
    const byId = new Map();

    for (const line of lines) {
      const parts = line.split("|");
      const baseCount = includeAttachments ? 21 : 14;
      if (parts.length < baseCount) continue;

      const messageId = parts[0];
      const guid = decodeSqlEscapes(parts[1] ?? "");
      const textFromColumn = decodeSqlEscapes(parts[2] ?? "");
      const text = textFromColumn || decodeAttributedBodyHex(parts[3] ?? "");
      const dateStr = parts[4] ?? "";
      const sender = parts[6] ?? "";
      const chatId = parts[7] ?? "";
      const chatGuid = decodeSqlEscapes(parts[8] ?? "");
      const chatIdentifier = decodeSqlEscapes(parts[9] ?? "");
      const displayName = decodeSqlEscapes(parts[10] ?? "");
      const assocType = parts[11] ?? "0";
      const associatedMessageGuid = decodeSqlEscapes(parts[12] ?? "");
      const associatedMessageEmoji = decodeSqlEscapes(parts[13] ?? "");
      const isTapback = isTapbackAssociatedType(assocType);

      if (!messageId || !dateStr) continue;
      if (assocType && assocType !== "0" && !isTapback) continue; // skip non-reaction system associated messages
      if (!sender.trim()) continue; // OpenClaw drops messages without sender

      let dateNs;
      try {
        dateNs = BigInt(dateStr);
      } catch {
        continue;
      }

      const existing = byId.get(messageId);
      if (!existing) {
        const unixMs = appleNsToUnixMs(dateNs);
        const createdAt = new Date(Number(unixMs)).toISOString();
        byId.set(messageId, {
          message_id: messageId,
          guid,
          text,
          date_ns: dateStr,
          date_ns_big: dateNs,
          created_at: createdAt,
          sender: sender.trim(),
          chat_id: chatId ? String(chatId) : undefined,
          chat_guid: chatGuid,
          chat_identifier: chatIdentifier,
          display_name: displayName,
          is_tapback: isTapback,
          is_reaction_add: isTapback ? !isTapbackRemovalType(assocType) : undefined,
          associated_message_type_number: Number.parseInt(String(assocType || "0"), 10),
          associated_message_guid: associatedMessageGuid,
          reaction_emoji: associatedMessageEmoji || reactionEmojiFromAssociatedType(assocType),
          attachments: [],
        });
      } else if (!existing.text && text) {
        existing.text = text;
      }

      if (includeAttachments) {
        const filename = decodeSqlEscapes(parts[14] ?? "");
        const mimeType = parts[15] ?? "";
        const attachmentId = parts[16] ?? "";
        const attachmentGuid = decodeSqlEscapes(parts[17] ?? "");
        const transferName = decodeSqlEscapes(parts[18] ?? "");
        const uti = decodeSqlEscapes(parts[19] ?? "");
        const totalBytesRaw = parts[20] ?? "";
        const attachmentPath = normalizeAttachmentPath(filename);
        if (attachmentPath) {
          let missing = false;
          let accessError = "";
          try {
            await fs.access(attachmentPath);
          } catch (err) {
            // Keep attachment metadata even when file isn't directly readable yet.
            // This allows OpenClaw to emit proper media placeholders and diagnostics.
            missing = true;
            accessError = err instanceof Error ? err.message : String(err);
          }

          let normalizedMime = normalizeMimeType(mimeType, attachmentPath, uti);
          if (!normalizedMime) normalizedMime = await sniffMimeTypeFromFilePath(attachmentPath);

          const originalPath = attachmentPath;
          let finalPath = attachmentPath;
          let finalMime = normalizedMime;
          if (finalMime === "image/heic" || finalMime === "image/heif") {
            const converted = await maybeConvertHeicToJpeg(attachmentPath, attachmentId);
            if (converted) {
              finalPath = converted;
              finalMime = "image/jpeg";
              missing = false;
            }
          } else if (finalMime === "audio/x-caf" || mimeTypeFromUti(uti) === "audio/x-caf") {
            const converted = await maybeConvertCafToM4a(attachmentPath, attachmentId);
            if (converted) {
              finalPath = converted;
              finalMime = "audio/mp4";
              missing = false;
            }
          }

          const fileName = path.basename(String(finalPath || originalPath || ""));
          const totalBytes = Number.parseInt(totalBytesRaw, 10);
          byId.get(messageId).attachments.push({
            // Legacy-compatible keys expected by OpenClaw media loaders.
            id: attachmentId || undefined,
            path: finalPath || undefined,
            filename: fileName || undefined,
            guid: attachmentGuid || undefined,
            transfer_name: transferName || undefined,
            uti: uti || undefined,
            total_bytes: Number.isFinite(totalBytes) ? totalBytes : undefined,
            // Extra diagnostics keys.
            attachment_id: attachmentId || undefined,
            attachment_guid: attachmentGuid || undefined,
            original_path: originalPath || undefined,
            mime_type: finalMime || undefined,
            missing,
            access_error: accessError || undefined,
          });
        }
      }
    }

    const records = Array.from(byId.values()).sort((a, b) =>
      a.date_ns_big < b.date_ns_big ? -1 : a.date_ns_big > b.date_ns_big ? 1 : 0,
    );

    for (const rec of records) {
      // Update lastMessageTime for all parsed rows to prevent re-query loops even if we skip emissions.
      if (rec.date_ns_big > lastMessageTime) { lastMessageTime = rec.date_ns_big; saveState(); }

      const hasDeliverableBody = Boolean(sanitizeInboundText(rec.text, rec.attachments).trim());
      const hasDeliverableMedia = Array.isArray(rec.attachments) && rec.attachments.length > 0;
      if (!rec.is_tapback && !hasDeliverableBody && !hasDeliverableMedia) {
        continue;
      }

      if (knownMessageIds.has(rec.message_id)) continue;
      knownMessageIds.add(rec.message_id);
      pruneKnownMessageIds();
      saveState();

      const msg = buildMessageObject(rec, includeAttachments);
      queuePendingNotification(rec.message_id, msg);
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      pollOnce().catch((err) => {
        writeJsonLine({ jsonrpc: "2.0", method: "error", params: { error: String(err) } });
      });
    }, 2000);
    pollOnce().catch((err) => {
      writeJsonLine({ jsonrpc: "2.0", method: "error", params: { error: String(err) } });
    });
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  async function handleRpcRequest(req) {
    const id = req?.id;
    const method = req?.method;
    const params = req?.params ?? {};

    if (id === undefined || id === null) return;

    try {
      switch (method) {
        case "chats.list": {
          writeResult(id, await listChatsFromDb(dbPath, { limit: params.limit }));
          return;
        }

        case "watch.subscribe": {
          const wantsAttachments =
            params && Object.prototype.hasOwnProperty.call(params, "attachments")
              ? Boolean(params.attachments)
              : true;
          if (debugPollLogs) {
            logErr("[rpc] watch.subscribe called, attachments=" + wantsAttachments);
          }
          includeAttachments = wantsAttachments;
          subscribed = true;
          subscriptionId = subscriptionId ?? `sub-${Date.now()}`;
          startPolling();
          writeResult(id, { subscription: subscriptionId });
          return;
        }

        case "watch.unsubscribe": {
          subscribed = false;
          stopPolling();
          writeResult(id, { ok: true });
          return;
        }

        case "send": {
          const target = parseSendTarget(params);
          let text = String(params.text ?? "");

          // Strip [[reply_to:XXX]] and [[reply_to_current]] tags that OpenClaw core prepends.
          // iMessage has no native reply-threading API, so these would leak as raw text.
          text = text.replace(/\[\[\s*(?:reply_to_current|reply_to\s*:\s*[^\]\n]*)\s*\]\]\s*/gi, "").trim();

          const filePath = params.file ? normalizeAttachmentPath(params.file) : "";

          if (!target) {
            throw new Error("Missing required parameter: to|chat_id|chat_guid|chat_identifier");
          }
          if (!text.trim() && !filePath) {
            throw new Error("Missing required parameter: text or file");
          }

          // OpenClaw uses placeholder text (e.g. "<media:image>") when sending attachments without a user-supplied
          // caption. Humans don't need (or want) that string.
          if (filePath && isOpenclawMediaPlaceholderText(text)) {
            text = "";
          }

          if (filePath) await assertSafeOutboundFilePath(filePath);

          let sendTargetKind = target.kind;
          let sendTargetValue = target.value;

          // Some OpenClaw code passes chat_identifier even for DMs, where chat_identifier is just the handle.
          // Normalize those to "handle" so AppleScript buddy/chat creation can resolve them.
          if (sendTargetKind === "chat_identifier" && looksLikeHandle(sendTargetValue) && !looksLikeChatId(sendTargetValue)) {
            sendTargetKind = "handle";
          }

          // Best-effort: when OpenClaw sends to chat_id (SQLite ROWID), map it to a stable identifier.
          if (sendTargetKind === "chat_id" && /^\d+$/.test(sendTargetValue)) {
            const mapped = await lookupChatTargetsFromRowId(dbPath, sendTargetValue).catch(() => null);
            if (mapped?.guid && looksLikeChatId(mapped.guid)) {
              sendTargetKind = "chat_guid";
              sendTargetValue = mapped.guid;
            } else if (mapped?.chat_identifier) {
              sendTargetValue = mapped.chat_identifier;
              sendTargetKind =
                looksLikeHandle(sendTargetValue) && !looksLikeChatId(sendTargetValue) ? "handle" : "chat_identifier";
            }
          }

          const stagedFilePath = filePath
            ? await stageAttachmentForMessages(filePath).catch((err) => {
                logErr(`[imessage-native] staging failed; sending original path. err=${String(err)}`);
                return filePath;
              })
            : undefined;

          await sendViaAppleScript({
            target: sendTargetValue,
            targetKind: sendTargetKind === "handle" ? "handle" : "chat",
            service: params.service,
            text,
            filePath: stagedFilePath,
            dbPath,
          });

          writeResult(id, { ok: true, messageId: `sent-${Date.now()}` });
          return;
        }

        default: {
          writeError(id, new Error(`Method not found: ${String(method)}`), -32601);
        }
      }
    } catch (err) {
      writeError(id, err);
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = String(line).trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      // Can't respond without a request id. Surface on stderr.
      logErr(`rpc parse error: ${String(err)}`);
      return;
    }
    handleRpcRequest(parsed).catch((err) => {
      logErr(`rpc handler error: ${String(err)}`);
    });
  });
  rl.on("close", () => {
    subscribed = false;
    stopPolling();
    process.exit(0);
  });

  // If OpenClaw kills us, shut down cleanly.
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      subscribed = false;
      stopPolling();
      process.exit(0);
    });
  }
}

async function buildStatusPayload() {
  const external = await tryExternalImsgStatus();
  if (externalStatusAvailable(external.payload)) {
    return {
      ...external.payload,
      success: true,
      backend: "external-imsg",
      external_cli: external.cli,
    };
  }

  const externalUnavailableReason = external.payload
    ? String(
        external.payload.message ||
          `External imsg ${external.payload.version ? `v${external.payload.version} ` : ""}reported advanced_features=false or v2_ready=false`,
      )
    : external.error;

  const blueBubbles = await probeBlueBubblesStatus();
  if (blueBubbles.available) {
    return {
      success: true,
      advanced_features: true,
      v2_ready: true,
      selectors: {
        sendTapback: true,
        sendRich: true,
        sendAttachment: true,
      },
      rpc_methods: ["send", "chats.list", "watch.subscribe", "watch.unsubscribe"],
      cliCapabilities: { sendRichSupportsAttachment: true },
      backend: "bluebubbles+native-applescript",
      bluebubbles_private_api: blueBubbles.privateApi,
      partial_bridge: true,
      warning:
        "BlueBubbles is configured for tapbacks. Rich sends and attachments use AppleScript fallback; edit/unsend/group private actions still require external imsg.",
    };
  }

  return {
    success: true,
    advanced_features: false,
    v2_ready: false,
    selectors: {},
    rpc_methods: ["send", "chats.list", "watch.subscribe", "watch.unsubscribe"],
    cliCapabilities: { sendRichSupportsAttachment: true },
    backend: "native-applescript",
    external_imsg: external.payload
      ? {
          version: external.payload.version,
          sip: external.payload.sip,
          basic_features: external.payload.basic_features,
          advanced_features: external.payload.advanced_features,
          v2_ready: external.payload.v2_ready,
          bridge_version: external.payload.bridge_version,
        }
      : undefined,
    error:
      externalUnavailableReason ||
      blueBubbles.error ||
      "Tapbacks require external imsg private bridge or a configured BlueBubbles server.",
  };
}

function printStatusHuman(status) {
  process.stdout.write(`native-applescript status\n`);
  process.stdout.write(`backend: ${status.backend || "native-applescript"}\n`);
  process.stdout.write(`advanced_features: ${status.advanced_features === true ? "yes" : "no"}\n`);
  process.stdout.write(`v2_ready: ${status.v2_ready === true ? "yes" : "no"}\n`);
  if (status.warning) process.stdout.write(`warning: ${status.warning}\n`);
  if (status.error) process.stdout.write(`error: ${status.error}\n`);
}

async function handleStatusCommand(argv) {
  const parsed = parseCliFlags(argv);
  const status = await buildStatusPayload();
  if (cliHasFlag(parsed, "json")) {
    printCliJson(status);
  } else {
    printStatusHuman(status);
  }
}

async function resolveActionMessageGuid(dbPath, rawMessageId) {
  const value = String(rawMessageId || "").trim();
  if (!value) return "";
  if (/^\d+$/.test(value)) {
    return (await lookupMessageGuidFromRowId(dbPath, value).catch(() => "")) || value;
  }
  return value;
}

async function handleTapbackCommand(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: native-applescript.mjs tapback --chat <chatGuid> --message <messageGuid> --kind <love|like|dislike|laugh|emphasize|question> [--part <n>] [--remove] [--db <path>] [--json]\n`);
    return;
  }

  const parsed = parseCliFlags(argv);
  const json = cliHasFlag(parsed, "json");
  const chatGuid = cliStringFlag(parsed, "chat");
  const rawMessageId = cliStringFlag(parsed, "message", "message-id", "messageId");
  const reaction = normalizeTapbackKind(cliStringFlag(parsed, "kind", "reaction"));
  const remove = cliHasFlag(parsed, "remove");
  const partIndex = parseCliPartIndex(cliFlag(parsed, "part", "part-index", "partIndex"));
  const { dbPath } = parseRpcArgs(argv);

  try {
    if (!chatGuid) throw new Error("Missing required flag: --chat");
    if (!rawMessageId) throw new Error("Missing required flag: --message");
    if (!reaction) throw new Error("Unsupported tapback kind. Use love, like, dislike, laugh, emphasize, or question.");

    const messageId = await resolveActionMessageGuid(dbPath, rawMessageId);
    const external = await tryExternalImsgStatus();
    if (externalStatusAvailable(external.payload)) {
      const result = await runExternalImsgJson([
        "tapback",
        "--chat",
        chatGuid,
        "--message",
        messageId,
        "--kind",
        reaction,
        "--part",
        String(partIndex),
        ...(remove ? ["--remove"] : []),
        ...(dbPath ? ["--db", dbPath] : []),
      ]);
      if (json) printCliJson({ success: true, ok: true, backend: "external-imsg", ...result });
      else process.stdout.write(`tapback ${remove ? "removed" : "sent"}\n`);
      return;
    }

    if (resolveBlueBubblesConfig()) {
      const result = await sendBlueBubblesReaction({ chatGuid, messageId, reaction, partIndex, remove });
      if (json) printCliJson(result);
      else process.stdout.write(`tapback ${remove ? "removed" : "sent"} via BlueBubbles\n`);
      return;
    }

    const reason = external.payload?.message || external.error || "no external imsg private bridge";
    throw new Error(
      `Tapbacks need external imsg with the private bridge available or BlueBubbles configured. Current imsg status: ${reason}. Set OPENCLAW_IMESSAGE_BLUEBUBBLES_URL and OPENCLAW_IMESSAGE_BLUEBUBBLES_PASSWORD to use BlueBubbles instead.`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) printCliJson({ success: false, ok: false, error: message });
    else logErr(message);
    process.exitCode = 1;
  }
}

async function handleSendRichCommand(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: native-applescript.mjs send-rich --chat <chatGuid> --text <text> [--file <path>] [--part <n>] [--reply-to <messageGuid>] [--effect <id>] [--format <json>] [--db <path>] [--json]\n`);
    return;
  }

  const parsed = parseCliFlags(argv);
  const json = cliHasFlag(parsed, "json");
  const chatGuid = cliStringFlag(parsed, "chat");
  const text = cliStringFlag(parsed, "text");
  const filePath = normalizeCliFilePath(cliStringFlag(parsed, "file"));
  const { dbPath } = parseRpcArgs(argv);

  try {
    if (!chatGuid) throw new Error("Missing required flag: --chat");
    if (!text.trim() && !filePath) throw new Error("Missing required flag: --text or --file");

    const external = await tryExternalImsgStatus();
    const needsRichBridge =
      cliHasFlag(parsed, "reply-to", "replyTo") ||
      cliHasFlag(parsed, "effect") ||
      cliHasFlag(parsed, "format");
    if (needsRichBridge && externalStatusAvailable(external.payload)) {
      const result = await runExternalImsgJson(["send-rich", ...argv]);
      const messageId = result.messageGuid || result.messageId || result.guid || result.id || "ok";
      if (json) printCliJson({ success: true, ok: true, backend: "external-imsg", messageId, ...result });
      else process.stdout.write(`${messageId}\n`);
      return;
    }

    if (filePath) await assertSafeActionFilePath(filePath);
    const stagedFilePath = filePath ? await stageAttachmentForMessages(filePath) : undefined;
    const target = resolveSendTargetFromChatGuid(chatGuid, cliStringFlag(parsed, "service"));
    await sendViaAppleScript({
      target: target.target,
      targetKind: target.targetKind,
      service: target.service,
      text,
      filePath: stagedFilePath,
      dbPath,
    });

    const result = {
      success: true,
      ok: true,
      backend: "native-applescript",
      messageId: `sent-${Date.now()}`,
      degraded: needsRichBridge || undefined,
    };
    if (json) printCliJson(result);
    else process.stdout.write(`${result.messageId}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) printCliJson({ success: false, ok: false, error: message });
    else logErr(message);
    process.exitCode = 1;
  }
}

async function handleSendAttachmentCommand(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`Usage: native-applescript.mjs send-attachment --chat <chatGuid> --file <path> [--audio] [--db <path>] [--json]\n`);
    return;
  }

  const parsed = parseCliFlags(argv);
  const json = cliHasFlag(parsed, "json");
  const chatGuid = cliStringFlag(parsed, "chat");
  const filePath = normalizeCliFilePath(cliStringFlag(parsed, "file"));
  const { dbPath } = parseRpcArgs(argv);

  try {
    if (!chatGuid) throw new Error("Missing required flag: --chat");
    if (!filePath) throw new Error("Missing required flag: --file");

    if (cliHasFlag(parsed, "audio")) {
      const external = await tryExternalImsgStatus();
      if (externalStatusAvailable(external.payload)) {
        const result = await runExternalImsgJson(["send-attachment", ...argv]);
        const messageId = result.messageGuid || result.messageId || result.guid || result.id || "ok";
        if (json) printCliJson({ success: true, ok: true, backend: "external-imsg", messageId, ...result });
        else process.stdout.write(`${messageId}\n`);
        return;
      }
    }

    await assertSafeActionFilePath(filePath);
    const stagedFilePath = await stageAttachmentForMessages(filePath);
    const target = resolveSendTargetFromChatGuid(chatGuid, cliStringFlag(parsed, "service"));
    await sendViaAppleScript({
      target: target.target,
      targetKind: target.targetKind,
      service: target.service,
      text: "",
      filePath: stagedFilePath,
      dbPath,
    });

    const result = { success: true, ok: true, backend: "native-applescript", messageId: `sent-${Date.now()}` };
    if (json) printCliJson(result);
    else process.stdout.write(`${result.messageId}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) printCliJson({ success: false, ok: false, error: message });
    else logErr(message);
    process.exitCode = 1;
  }
}

async function handleChatsCommand(argv) {
  const parsed = parseCliFlags(argv);
  const { dbPath } = parseRpcArgs(argv);
  const result = await listChatsFromDb(dbPath, { limit: cliStringFlag(parsed, "limit") || 1000 });
  if (cliHasFlag(parsed, "json")) {
    printCliJson({ success: true, ok: true, ...result });
  } else {
    process.stdout.write(`${result.count} chats\n`);
  }
}

async function handleDelegatedPrivateCommand(cmd, argv) {
  const parsed = parseCliFlags(argv);
  const json = cliHasFlag(parsed, "json");
  try {
    const result = await runExternalImsgJson([cmd, ...argv]);
    if (json) printCliJson({ success: true, ok: true, backend: "external-imsg", ...result });
    else process.stdout.write(`ok\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) printCliJson({ success: false, ok: false, error: message });
    else logErr(message);
    process.exitCode = 1;
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    printRpcHelp();
    process.exit(0);
  }

  switch (cmd) {
    case "rpc": {
      if (rest.includes("--help") || rest.includes("-h")) {
        printRpcHelp();
        process.exit(0);
      }
      const { dbPath } = parseRpcArgs(rest);
      await runRpcServer({ dbPath });
      return;
    }
    case "status":
      await handleStatusCommand(rest);
      return;
    case "tapback":
      await handleTapbackCommand(rest);
      return;
    case "send-rich":
      await handleSendRichCommand(rest);
      return;
    case "send-attachment":
      await handleSendAttachmentCommand(rest);
      return;
    case "chats":
      await handleChatsCommand(rest);
      return;
    case "edit":
    case "unsend":
    case "chat-name":
    case "chat-photo":
    case "chat-add-member":
    case "chat-remove-member":
    case "chat-leave":
      await handleDelegatedPrivateCommand(cmd, rest);
      return;
    default:
      logErr(`Unknown command: ${cmd}`);
      process.exit(1);
  }
}

main().catch((err) => {
  logErr(String(err?.stack ?? err));
  process.exit(1);
});
