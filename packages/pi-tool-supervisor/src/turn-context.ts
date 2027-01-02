import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse, type Command, type Redirect } from "unbash";
import {
  classifyBashRunner,
  collectCommandsAndRedirects,
  collectNestedScriptsFromCommand,
  commandBaseName,
  extractInlineCodeArguments,
  MAX_BASH_RECURSION_DEPTH,
  unwrapBashCommand,
  wordHasDynamicExpansion,
} from "./bash-ast-utils.ts";

export const PI_TOOL_CONFIRM_V1_PREFIX = "BRIDGE_PI_TOOL_CONFIRM_V1:";

export type ToolActionKind = "routine" | "destructive";

export type ToolSafetyCategory =
  | "box-internal"
  | "external-read"
  | "external-write-routine"
  | "external-write-destructive";

export interface ToolSafetyClassification {
  category: ToolSafetyCategory;
  actionKind: ToolActionKind;
  isExternalRead: boolean;
  isExternalWrite: boolean;
  concreteTarget?: string;
}

export interface ToolConfirmPayloadV1 {
  version: 1;
  toolCallId: string;
  toolName: string;
  target: string | null;
  actionKind: ToolActionKind;
  summary: string;
  reason: string;
  taintedByExternalRead: boolean;
  degradedFromFailure: boolean;
}

export interface ToolConfirmPromptCopy {
  title: string;
  body: string;
}

export interface ExtractedUserTurnIntent {
  userRequest: string;
  hadHostContextBlocks: boolean;
}

export interface BoundedApprovalRequest {
  toolName: string;
  target?: string | null;
  actionKind: ToolActionKind;
  degradedFromFailure: boolean;
}

const MAX_RECORDED_EXTERNAL_SOURCES = 20;

const HOST_BRACKET_PREFIXES = [
  "话题中在此之前已有的消息",
  "用户引用了一条消息",
  "本条消息的发信人",
  "本条消息的发送时间",
  "本条消息的来源链接",
  "本条消息的飞书话题",
  "同群引用作者",
  "本条消息提及的群成员",
  "成员协作参考",
  "话题上下文",
  "群聊上下文",
  "引用消息",
  "Previous messages in this topic",
  "Earlier messages in this topic",
  "Earlier messages in this thread",
  "The user replied to a message",
  "User quoted a message",
  "Quoted message",
  "Sender of this message",
  "Message sender",
  "Message timestamp",
  "Message source link",
  "Feishu topic of this message",
  "Lark topic of this message",
  "Topic of this message",
  "Source link",
  "Quoted author",
  "Mentioned members",
  "Member collaboration",
] as const;

const CONTAINER_HEADER_PREFIXES = [
  "话题中在此之前已有的消息",
  "用户引用了一条消息",
  "话题上下文",
  "群聊上下文",
  "引用消息",
  "Previous messages in this topic",
  "Earlier messages in this topic",
  "Earlier messages in this thread",
  "The user replied to a message",
  "User quoted a message",
  "Quoted message",
] as const;

/** Greedy match through the final closing tag so inner fake tags cannot truncate stripping. */
const FORWARDED_MESSAGES_GREEDY = /<forwarded_messages\b[^>]*>[\s\S]*<\/forwarded_messages>/gi;
const FORWARDED_MESSAGES_UNCLOSED = /<forwarded_messages\b[^>]*>[\s\S]*$/i;

const DESTRUCTIVE_TOOL_NAME = /(?:^|[_.:-])(?:delete|remove|destroy|drop|purge|truncate|clear|wipe|reset|revoke|kill|terminate|shutdown|rollback|force[_-]?push|deploy[_-]?prod|release[_-]?prod)(?:$|[_.:-])/i;
const EXTERNAL_READ_TOOL_NAME = /(?:web[_-]?fetch|fetch[_-]?url|search[_-]?web|web[_-]?search|http[_-]?get|local[_-]?files?[_.:-]?(?:list|read|stat|search)|attachment|(?:^|[_.:-])(?:read|get|list|search|query|fetch|download|inspect|view|history|context|dump|snapshot|describe|stat|show)(?:$|[_.:-]))/i;
/** Matches explicit write verbs at token boundaries; excludes resource nouns like message/email/comment. */
const EXTERNAL_WRITE_TOOL_NAME = /(?:^|[_.:-])(?:send|post|reply|notify|write|create|update|patch|put|edit|append|insert|upload|publish|push|merge|approve|commit|submit|transfer|pay|refund|sync|trigger|deploy|share|grant|invite|add|set|modify|save|dispatch|broadcast|emit|http[_-]?request)(?:$|[_.:-])/i;
const DESTRUCTIVE_ACTION_VALUE = /^(?:delete|remove|destroy|drop|purge|truncate|clear|wipe|reset|revoke|force[_-]?push)$/i;

const BASH_DESTRUCTIVE_PATTERN = /\b(?:rm\s+-[a-zA-Z]*[rf]|rmdir|shred|truncate|mkfs|dd\s+if=|git\s+push\s+(?:--force|-f\b|--force-with-lease)|git\s+reset\s+--hard|git\s+clean\s+-[a-zA-Z]*f|kubectl\s+delete|docker\s+(?:rm|rmi|system\s+prune)|drop\s+table|delete\s+from)\b/i;
const BASH_CURL_WRITE_FLAGS = new Set([
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "-F",
  "--form",
  "-T",
  "--upload-file",
  "--json",
  "--post-data",
  "--post-file",
  "--body-data",
  "--body-file",
]);
const BASH_CURL_WRITE_PREFIXES = [
  "--data=",
  "--data-raw=",
  "--data-binary=",
  "--data-urlencode=",
  "--form=",
  "--upload-file=",
  "--json=",
  "--post-data=",
  "--post-file=",
  "--body-data=",
  "--body-file=",
];
const CURL_NON_TARGET_VALUE_FLAGS = new Set([
  "-H",
  "--header",
  "-e",
  "--referer",
  "-x",
  "--proxy",
  "-A",
  "--user-agent",
  "-u",
  "--user",
  "-b",
  "--cookie",
  "-c",
  "--cookie-jar",
  "-o",
  "--output",
  "-w",
  "--write-out",
  "-X",
  "--request",
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "-F",
  "--form",
  "-T",
  "--upload-file",
  "--json",
  "--connect-timeout",
  "-m",
  "--max-time",
]);
const WGET_NON_TARGET_VALUE_FLAGS = new Set([
  "-O",
  "--output-document",
  "-o",
  "--output-file",
  "--header",
  "--referer",
  "-U",
  "--user-agent",
  "--method",
  "--post-data",
  "--post-file",
  "--body-data",
  "--body-file",
]);
const BASH_EXTERNAL_WRITE_COMMANDS = new Set(["scp", "rsync", "ssh", "rclone", "ossutil"]);
const BASH_LOCAL_MUTATING_COMMANDS = new Set(["cp", "mv", "rm", "rmdir", "tee", "touch", "mkdir", "chmod", "chown", "ln", "dd", "truncate", "install"]);
const SAFE_SYSTEM_PATH_PREFIXES = ["/usr/", "/bin/", "/sbin/", "/dev/", "/proc/", "/sys/", "/opt/homebrew/"];
const INPUT_REDIRECT_OPERATORS = new Set(["<", "<>"]);
const OUTPUT_REDIRECT_OPERATORS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);

const COMPOSITE_TARGET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["app_token", "table_id"],
  ["appToken", "tableId"],
  ["spreadsheet_token", "sheet_id"],
  ["spreadsheetToken", "sheetId"],
  ["bucket", "key"],
];

const SINGLE_TARGET_KEYS = [
  "chat_id",
  "chatId",
  "receive_id",
  "receiveId",
  "open_id",
  "openId",
  "user_id",
  "userId",
  "doc_token",
  "docToken",
  "document_id",
  "documentId",
  "wiki_token",
  "wikiToken",
  "node_token",
  "nodeToken",
  "app_token",
  "appToken",
  "table_id",
  "tableId",
  "spreadsheet_token",
  "spreadsheetToken",
  "file_token",
  "fileToken",
  "folder_token",
  "folderToken",
  "channel_id",
  "channelId",
  "project_id",
  "projectId",
  "mr_iid",
  "pr_number",
  "issue_id",
  "recipient",
  "email",
  "to",
  "url",
  "endpoint",
  "target",
  "file_path",
  "path",
] as const;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function expandTildePath(rawPath: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function safeRealpath(targetPath: string): string {
  const resolved = resolve(targetPath);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolved;
      tail.push(basename(current));
      current = parent;
    }
  }
}

function isInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  const realDir = safeRealpath(directoryPath);
  const expanded = expandTildePath(candidatePath);
  const resolvedCandidate = isAbsolute(expanded) ? resolve(expanded) : resolve(directoryPath, expanded);
  const realCandidate = safeRealpath(resolvedCandidate);
  const rel = relative(realDir, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isAttachmentPath(candidatePath: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  const attachmentDir = env.BRIDGE_PI_ATTACHMENT_DIR?.trim();
  if (!attachmentDir) return false;
  const expanded = expandTildePath(candidatePath);
  const resolvedCandidate = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  return isInsideDirectory(resolvedCandidate, attachmentDir);
}

function matchesPrefix(content: string, prefixes: readonly string[]): boolean {
  const trimmed = content.trimStart();
  return prefixes.some((prefix) => trimmed.startsWith(prefix));
}

function looksLikeEscapingPathArg(arg: string): boolean {
  if (!arg || arg.startsWith("-") || /^https?:\/\//i.test(arg)) return false;
  if (arg === "~" || arg.startsWith("~/")) return true;
  if (arg.startsWith("/") && !arg.startsWith("//")) {
    return !SAFE_SYSTEM_PATH_PREFIXES.some((prefix) => arg.startsWith(prefix));
  }
  return arg === ".." || arg.startsWith("../") || arg.includes("/../") || arg.endsWith("/..");
}

/**
 * Strips leading host-injected context blocks (bracketed metadata/history/quote headers and
 * `<forwarded_messages>` blocks) so only the requester's own input enters the safety review.
 * Fails closed (drops ambiguous blocks) when a known host prefix has unbalanced brackets.
 */
export function extractUserTurnIntent(rawPrompt: string): ExtractedUserTurnIntent {
  let hadHostContextBlocks = false;
  let remaining = rawPrompt.replace(/\r\n/g, "\n");

  remaining = remaining.replace(FORWARDED_MESSAGES_GREEDY, () => {
    hadHostContextBlocks = true;
    return "";
  });
  if (FORWARDED_MESSAGES_UNCLOSED.test(remaining)) {
    hadHostContextBlocks = true;
    remaining = remaining.replace(FORWARDED_MESSAGES_UNCLOSED, "");
  }
  remaining = remaining.trimStart();

  while (remaining.startsWith("[")) {
    const afterOpen = remaining.slice(1);
    if (!matchesPrefix(afterOpen, HOST_BRACKET_PREFIXES)) break;

    hadHostContextBlocks = true;
    const firstNewline = remaining.indexOf("\n");
    const firstLine = firstNewline >= 0 ? remaining.slice(0, firstNewline) : remaining;
    const firstLineTrimmed = firstLine.trimEnd();
    const isContainerHeader = matchesPrefix(afterOpen, CONTAINER_HEADER_PREFIXES);

    // Case 1: Single-line host block terminating with `]` at end of line 1.
    if (firstLineTrimmed.endsWith("]")) {
      const inner = firstLineTrimmed.slice(1, -1);
      let after = firstNewline >= 0 ? remaining.slice(firstNewline + 1) : "";
      const isBareContainerHeader = isContainerHeader && !/[:：]\s*\S/.test(inner);
      if (isBareContainerHeader && after.length > 0 && !after.startsWith("[")) {
        const blankSeparator = after.indexOf("\n\n");
        if (blankSeparator >= 0) {
          after = after.slice(blankSeparator + 2);
        } else {
          // Bare container header with body but no blank separator to user message -> fail-closed.
          remaining = "";
          break;
        }
      }
      remaining = after.trimStart();
      continue;
    }

    // Case 2: Multi-line host block (line 1 does not end with `]`).
    // Prefer a standalone closing bracket line `\n]` followed by blank line, next block, or EOF
    // (immune to forged standalone `]` lines or lone `]`/`[` inside quoted text).
    const standaloneBoundaryClose = /\n\](?=\n\n|\n\[|$)/.exec(remaining);
    if (standaloneBoundaryClose) {
      remaining = remaining.slice(standaloneBoundaryClose.index + standaloneBoundaryClose[0].length).trimStart();
      continue;
    }
    const standaloneClose = /\n\](?=\n|$)/.exec(remaining);
    if (standaloneClose) {
      remaining = remaining.slice(standaloneClose.index + standaloneClose[0].length).trimStart();
      continue;
    }

    // Fallback for multi-line block ending with `]` right before `\n\n`, `\n[`, or EOF.
    const blockEndMatch = /\](?=\n\n|\n\[|$)/.exec(remaining);
    if (blockEndMatch && blockEndMatch.index > firstLine.length) {
      remaining = remaining.slice(blockEndMatch.index + 1).trimStart();
      continue;
    }

    // Known host prefix with unclosed or structurally ambiguous brackets -> fail-closed.
    remaining = "";
    break;
  }

  return {
    userRequest: remaining.trim(),
    hadHostContextBlocks,
  };
}

/**
 * Extracts a single literal HTTP(S) target URL only when `unbash` proves the command is one
 * simple `curl`/`wget` invocation with no pipelines, compound operators, substitutions, or redirects.
 */
function extractSingleSimpleHttpTarget(commandText: string): string | undefined {
  const ast = parse(commandText);
  if (ast.errors && ast.errors.length > 0) return undefined;
  if (ast.commands.length !== 1) return undefined;
  const statement = ast.commands[0]!;
  if (statement.background || statement.redirects.length > 0) return undefined;
  if (statement.command.type !== "Command") return undefined;

  const command = statement.command;
  if (command.redirects.length > 0) return undefined;
  const nested: ReturnType<typeof parse>[] = [];
  collectNestedScriptsFromCommand(command, nested);
  if (nested.length > 0) return undefined;
  if (wordHasDynamicExpansion(command.name)) return undefined;
  for (const arg of command.suffix) {
    if (wordHasDynamicExpansion(arg)) return undefined;
  }

  const { head, args, envSplitStrings } = unwrapBashCommand(command);
  if (envSplitStrings.length > 0 || !head) return undefined;
  const base = commandBaseName(head.value);
  if (base !== "curl" && base !== "wget") return undefined;

  const valueFlags = base === "curl" ? CURL_NON_TARGET_VALUE_FLAGS : WGET_NON_TARGET_VALUE_FLAGS;
  const urls: string[] = [];
  let stopFlags = false;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!.value;
    if (!stopFlags && value === "--") {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && value.startsWith("-")) {
      if (valueFlags.has(value)) {
        index += 1;
      }
      continue;
    }
    if (/^https?:\/\/\S+$/i.test(value)) {
      urls.push(value);
    }
  }
  const uniqueUrls = [...new Set(urls)];
  return uniqueUrls.length === 1 ? uniqueUrls[0] : undefined;
}

function extractConcreteTarget(
  toolName: string,
  params: Record<string, unknown>,
  cwd: string,
): string | undefined {
  for (const [firstKey, secondKey] of COMPOSITE_TARGET_PAIRS) {
    const first = nonEmptyString(params[firstKey]);
    const second = nonEmptyString(params[secondKey]);
    if (first && second) return `${first}:${second}`;
  }
  for (const key of SINGLE_TARGET_KEYS) {
    const value = nonEmptyString(params[key]);
    if (!value) continue;
    if (key === "file_path" || key === "path") {
      const expanded = expandTildePath(value);
      const resolved = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
      return isInsideDirectory(resolved, cwd)
        ? relative(safeRealpath(cwd), safeRealpath(resolved)).replaceAll("\\", "/") || "."
        : resolved;
    }
    return value;
  }
  if (toolName === "bash" && typeof params.command === "string") {
    return extractSingleSimpleHttpTarget(params.command);
  }
  return undefined;
}

interface BashSafetyFlags {
  isExternalRead: boolean;
  isExternalWrite: boolean;
  destructive: boolean;
}

function inspectRedirectSafety(
  redirect: Redirect,
  cwd: string,
  env: NodeJS.ProcessEnv,
  flags: BashSafetyFlags,
): void {
  const target = redirect.target?.value;
  if (!target) return;
  if (SAFE_SYSTEM_PATH_PREFIXES.some((prefix) => target.startsWith(prefix))) return;
  const outsideCwd = !isInsideDirectory(target, cwd);
  const inAttachment = isAttachmentPath(target, cwd, env);
  if (INPUT_REDIRECT_OPERATORS.has(redirect.operator) && (outsideCwd || inAttachment)) {
    flags.isExternalRead = true;
  }
  if (OUTPUT_REDIRECT_OPERATORS.has(redirect.operator) && outsideCwd) {
    flags.isExternalWrite = true;
  }
}

function analyzeBashCommandRecursive(
  commandText: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  flags: BashSafetyFlags,
  depth: number,
): void {
  if (depth > MAX_BASH_RECURSION_DEPTH) {
    // Exceeding safe nesting depth conservatively triggers both taint and external-write confirmation.
    flags.isExternalRead = true;
    flags.isExternalWrite = true;
    return;
  }
  if (BASH_DESTRUCTIVE_PATTERN.test(commandText)) {
    flags.destructive = true;
  }
  const ast = parse(commandText);
  const commands: Command[] = [];
  const redirects: Redirect[] = [];
  collectCommandsAndRedirects(ast, commands, redirects);

  for (const redirect of redirects) {
    inspectRedirectSafety(redirect, cwd, env, flags);
  }

  for (const command of commands) {
    const { head, args, envSplitStrings } = unwrapBashCommand(command);
    for (const splitString of envSplitStrings) {
      analyzeBashCommandRecursive(splitString, cwd, env, flags, depth + 1);
    }
    if (!head) continue;
    const base = commandBaseName(head.value);
    const argValues = args.map((word) => word.value);

    const runner = classifyBashRunner(base);
    if (runner === "shell") {
      const inline = extractInlineCodeArguments("shell", args);
      for (const snippet of inline.snippets) {
        analyzeBashCommandRecursive(snippet, cwd, env, flags, depth + 1);
      }
      for (const redirect of command.redirects) {
        if (typeof redirect.content === "string" && redirect.content.trim()) {
          analyzeBashCommandRecursive(redirect.content, cwd, env, flags, depth + 1);
        }
      }
    }

    if (base === "curl" || base === "wget") {
      flags.isExternalRead = true;
      let httpMethod = "";
      for (let index = 0; index < argValues.length; index += 1) {
        const arg = argValues[index]!;
        if ((arg === "-X" || arg === "--request" || arg === "--method") && argValues[index + 1]) {
          httpMethod = argValues[index + 1]!.toUpperCase();
        } else if (arg.startsWith("-X") && arg.length > 2) {
          httpMethod = arg.slice(2).toUpperCase();
        } else if (arg.startsWith("--request=")) {
          httpMethod = arg.slice("--request=".length).toUpperCase();
        } else if (arg.startsWith("--method=")) {
          httpMethod = arg.slice("--method=".length).toUpperCase();
        }
        if (
          BASH_CURL_WRITE_FLAGS.has(arg) ||
          BASH_CURL_WRITE_PREFIXES.some((prefix) => arg.startsWith(prefix)) ||
          (base === "curl" && (/^-(?:d|F|T).+/.test(arg)))
        ) {
          flags.isExternalWrite = true;
        }
      }
      if (httpMethod === "DELETE") {
        flags.isExternalWrite = true;
        flags.destructive = true;
      } else if (httpMethod && httpMethod !== "GET" && httpMethod !== "HEAD") {
        flags.isExternalWrite = true;
      }
    } else if (base === "git") {
      const subcommand = argValues.find((arg) => !arg.startsWith("-"));
      if (subcommand === "push") {
        flags.isExternalWrite = true;
        if (argValues.some((arg) => arg === "--force" || arg === "-f" || arg === "--force-with-lease" || arg === "--delete")) {
          flags.destructive = true;
        }
      } else if (subcommand === "fetch" || subcommand === "pull" || subcommand === "clone") {
        flags.isExternalRead = true;
      }
    } else if (base === "npm" || base === "pnpm") {
      if (argValues.includes("publish")) flags.isExternalWrite = true;
    } else if (BASH_EXTERNAL_WRITE_COMMANDS.has(base)) {
      flags.isExternalWrite = true;
    } else if (base === "aws" || base === "kubectl" || base === "gh" || base === "glab") {
      if (argValues.some((arg) => /^(?:delete|rm|destroy|remove|purge)$/i.test(arg))) {
        flags.isExternalWrite = true;
        flags.destructive = true;
      } else if (argValues.some((arg) => /^(?:cp|sync|put|create|apply|patch|post|merge|close|comment|edit)$/i.test(arg))) {
        flags.isExternalWrite = true;
      } else {
        flags.isExternalRead = true;
      }
    }

    const isMutatingLocalCmd = BASH_LOCAL_MUTATING_COMMANDS.has(base)
      || (base === "sed" && argValues.some((arg) => arg === "-i" || arg.startsWith("-i")));

    for (const arg of argValues) {
      if (!looksLikeEscapingPathArg(arg)) continue;
      const inAttachment = isAttachmentPath(arg, cwd, env);
      const outsideCwd = !isInsideDirectory(arg, cwd);
      if (inAttachment || outsideCwd) {
        flags.isExternalRead = true;
        if (isMutatingLocalCmd && outsideCwd) {
          flags.isExternalWrite = true;
          if (base === "rm" || base === "rmdir" || base === "truncate") {
            flags.destructive = true;
          }
        }
      }
    }
  }
}

function classifyBashCommand(
  commandText: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  concreteTarget?: string,
): ToolSafetyClassification {
  const flags: BashSafetyFlags = {
    isExternalRead: false,
    isExternalWrite: false,
    destructive: false,
  };
  analyzeBashCommandRecursive(commandText, cwd, env, flags, 0);

  if (flags.isExternalWrite) {
    return {
      category: flags.destructive ? "external-write-destructive" : "external-write-routine",
      actionKind: flags.destructive ? "destructive" : "routine",
      isExternalRead: flags.isExternalRead,
      isExternalWrite: true,
      concreteTarget,
    };
  }
  if (flags.isExternalRead) {
    return {
      category: "external-read",
      actionKind: flags.destructive ? "destructive" : "routine",
      isExternalRead: true,
      isExternalWrite: false,
      concreteTarget,
    };
  }
  return {
    category: "box-internal",
    actionKind: flags.destructive ? "destructive" : "routine",
    isExternalRead: false,
    isExternalWrite: false,
    concreteTarget,
  };
}

/** Classifies a tool call into box-internal, external-read, or external-write (routine/destructive). */
export function classifyToolActionSafety(options: {
  toolName: string;
  params: Record<string, unknown>;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): ToolSafetyClassification {
  const { toolName, params, cwd, env = process.env } = options;
  const concreteTarget = extractConcreteTarget(toolName, params, cwd);

  if (toolName === "read" || toolName === "ls" || toolName === "find" || toolName === "grep") {
    const rawPath = nonEmptyString(params.file_path ?? params.path ?? params.directory);
    if (rawPath && (isAttachmentPath(rawPath, cwd, env) || !isInsideDirectory(rawPath, cwd))) {
      return {
        category: "external-read",
        actionKind: "routine",
        isExternalRead: true,
        isExternalWrite: false,
        concreteTarget,
      };
    }
    return {
      category: "box-internal",
      actionKind: "routine",
      isExternalRead: false,
      isExternalWrite: false,
      concreteTarget,
    };
  }

  if (toolName === "write" || toolName === "edit") {
    const rawPath = nonEmptyString(params.file_path ?? params.path);
    if (rawPath && !isInsideDirectory(rawPath, cwd)) {
      return {
        category: "external-write-routine",
        actionKind: "routine",
        isExternalRead: false,
        isExternalWrite: true,
        concreteTarget,
      };
    }
    return {
      category: "box-internal",
      actionKind: "routine",
      isExternalRead: false,
      isExternalWrite: false,
      concreteTarget,
    };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const command = nonEmptyString(params.command) ?? "";
    return classifyBashCommand(command, cwd, env, concreteTarget);
  }

  const actionParam = nonEmptyString(params.action ?? params.operation ?? params.method) ?? "";
  if (DESTRUCTIVE_TOOL_NAME.test(toolName) || DESTRUCTIVE_ACTION_VALUE.test(actionParam)) {
    return {
      category: "external-write-destructive",
      actionKind: "destructive",
      isExternalRead: false,
      isExternalWrite: true,
      concreteTarget,
    };
  }

  const methodUpper = nonEmptyString(params.method)?.toUpperCase();
  if (methodUpper === "DELETE") {
    return {
      category: "external-write-destructive",
      actionKind: "destructive",
      isExternalRead: false,
      isExternalWrite: true,
      concreteTarget,
    };
  }
  if (methodUpper === "POST" || methodUpper === "PUT" || methodUpper === "PATCH") {
    return {
      category: "external-write-routine",
      actionKind: "routine",
      isExternalRead: false,
      isExternalWrite: true,
      concreteTarget,
    };
  }
  if (methodUpper === "GET" || methodUpper === "HEAD") {
    return {
      category: "external-read",
      actionKind: "routine",
      isExternalRead: true,
      isExternalWrite: false,
      concreteTarget,
    };
  }

  const looksRead = EXTERNAL_READ_TOOL_NAME.test(toolName);
  const looksWrite = EXTERNAL_WRITE_TOOL_NAME.test(toolName);
  if (looksWrite && !looksRead) {
    return {
      category: "external-write-routine",
      actionKind: "routine",
      isExternalRead: false,
      isExternalWrite: true,
      concreteTarget,
    };
  }
  if (looksRead && !looksWrite) {
    return {
      category: "external-read",
      actionKind: "routine",
      isExternalRead: true,
      isExternalWrite: false,
      concreteTarget,
    };
  }
  if (looksWrite) {
    return {
      category: "external-write-routine",
      actionKind: "routine",
      isExternalRead: false,
      isExternalWrite: true,
      concreteTarget,
    };
  }

  return {
    category: "box-internal",
    actionKind: "routine",
    isExternalRead: false,
    isExternalWrite: false,
    concreteTarget,
  };
}

/** Builds dual-mode confirmation arguments: structured JSON title for RPC, plain text for TUI. */
export function buildToolConfirmPrompt(
  mode: string | undefined,
  payload: ToolConfirmPayloadV1,
  copy: ToolConfirmPromptCopy,
): { title: string; message: string } {
  const title = mode === "rpc"
    ? `${PI_TOOL_CONFIRM_V1_PREFIX}${JSON.stringify(payload)}`
    : copy.title;
  return { title, message: copy.body };
}

function buildApprovalKey(
  turnId: number,
  taintEpoch: number,
  toolName: string,
  target: string,
): string {
  return JSON.stringify([turnId, taintEpoch, toolName, target.trim(), "routine"]);
}

/** Per-turn state tracking user intent, newly written scripts, external read taint, and bounded grants. */
export class TurnSafetyState {
  private turnId = 0;
  private taintEpoch = 0;
  private userRequest = "";
  private hadHostContextBlocks = false;
  private readonly newlyWrittenPaths = new Set<string>();
  private taintedByExternalRead = false;
  private readonly externalReadSources: string[] = [];
  private readonly boundedApprovals = new Set<string>();

  beginTurn(rawPrompt: string): void {
    this.turnId += 1;
    this.taintEpoch = 0;
    this.newlyWrittenPaths.clear();
    this.taintedByExternalRead = false;
    this.externalReadSources.length = 0;
    this.boundedApprovals.clear();
    const extracted = extractUserTurnIntent(rawPrompt);
    this.userRequest = extracted.userRequest;
    this.hadHostContextBlocks = extracted.hadHostContextBlocks;
  }

  appendInput(text: string, streamingBehavior?: "steer" | "followUp"): void {
    if (streamingBehavior === "followUp") return;
    const extracted = extractUserTurnIntent(text);
    if (!extracted.userRequest) return;
    if (streamingBehavior === "steer") {
      this.userRequest = this.userRequest
        ? `${this.userRequest}\n${extracted.userRequest}`
        : extracted.userRequest;
      this.hadHostContextBlocks = this.hadHostContextBlocks || extracted.hadHostContextBlocks;
      return;
    }
    if (!this.userRequest) {
      this.userRequest = extracted.userRequest;
      this.hadHostContextBlocks = extracted.hadHostContextBlocks;
    }
  }

  recordWorkspaceWrite(filePath: string, cwd: string): void {
    if (!filePath.trim()) return;
    const resolved = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath);
    if (!isInsideDirectory(resolved, cwd)) return;
    const realCwd = safeRealpath(cwd);
    const realFile = safeRealpath(resolved);
    const relPath = relative(realCwd, realFile).replaceAll("\\", "/");
    this.newlyWrittenPaths.add(resolved);
    this.newlyWrittenPaths.add(realFile);
    if (relPath) this.newlyWrittenPaths.add(relPath);
  }

  recordExternalRead(source?: string): void {
    this.taintedByExternalRead = true;
    // Any new external read invalidates all prior same-turn bounded approvals.
    this.taintEpoch += 1;
    this.boundedApprovals.clear();
    const normalized = source?.trim();
    if (normalized && !this.externalReadSources.includes(normalized) && this.externalReadSources.length < MAX_RECORDED_EXTERNAL_SOURCES) {
      this.externalReadSources.push(normalized);
    }
  }

  getNewlyWrittenPaths(): ReadonlySet<string> {
    return this.newlyWrittenPaths;
  }

  getUserRequest(): string {
    return this.userRequest;
  }

  hadHostBlocks(): boolean {
    return this.hadHostContextBlocks;
  }

  isTaintedByExternalRead(): boolean {
    return this.taintedByExternalRead;
  }

  getExternalReadSources(): readonly string[] {
    return this.externalReadSources;
  }

  hasBoundedApproval(request: BoundedApprovalRequest): boolean {
    if (request.actionKind !== "routine" || request.degradedFromFailure) return false;
    const target = request.target?.trim();
    if (!target) return false;
    return this.boundedApprovals.has(buildApprovalKey(this.turnId, this.taintEpoch, request.toolName, target));
  }

  recordBoundedApproval(request: BoundedApprovalRequest): boolean {
    if (request.actionKind !== "routine" || request.degradedFromFailure) return false;
    const target = request.target?.trim();
    if (!target) return false;
    this.boundedApprovals.add(buildApprovalKey(this.turnId, this.taintEpoch, request.toolName, target));
    return true;
  }

  reset(): void {
    this.turnId += 1;
    this.taintEpoch = 0;
    this.userRequest = "";
    this.hadHostContextBlocks = false;
    this.newlyWrittenPaths.clear();
    this.taintedByExternalRead = false;
    this.externalReadSources.length = 0;
    this.boundedApprovals.clear();
  }
}
