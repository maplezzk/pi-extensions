import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse, type Command, type Node } from "unbash";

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

const FORWARDED_MESSAGES_BLOCK = /<forwarded_messages\b[^>]*>[\s\S]*?<\/forwarded_messages>/gi;

const DESTRUCTIVE_TOOL_NAME = /(?:^|[_.:-])(?:delete|remove|destroy|drop|purge|truncate|clear|wipe|reset|revoke|kill|terminate|shutdown|rollback|force[_-]?push|deploy[_-]?prod|release[_-]?prod)(?:$|[_.:-])/i;
const EXTERNAL_READ_TOOL_NAME = /(?:web[_-]?fetch|fetch[_-]?url|search[_-]?web|web[_-]?search|http[_-]?get|local[_-]?files?[_.:-]?(?:list|read|stat|search)|attachment|(?:^|[_.:-])(?:read|get|list|search|query|fetch|download|inspect|view|history|context|dump|snapshot)(?:$|[_.:-]))/i;
const EXTERNAL_WRITE_TOOL_NAME = /(?:send|post|reply|notify|message|mail|email|write|create|update|patch|put|edit|append|insert|upload|publish|push|merge|approve|commit|submit|transfer|pay|refund|sync|trigger|deploy|comment|share|grant|invite|webhook|http[_-]?request)/i;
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
]);
const BASH_EXTERNAL_WRITE_COMMANDS = new Set(["scp", "rsync", "ssh", "rclone", "ossutil"]);
const SAFE_SYSTEM_PATH_PREFIXES = ["/usr/", "/bin/", "/sbin/", "/dev/", "/proc/", "/sys/", "/opt/homebrew/"];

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
  const resolvedCandidate = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(directoryPath, candidatePath);
  const realCandidate = safeRealpath(resolvedCandidate);
  const rel = relative(realDir, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isAttachmentPath(candidatePath: string, cwd: string, env: NodeJS.ProcessEnv): boolean {
  const attachmentDir = env.BRIDGE_PI_ATTACHMENT_DIR?.trim();
  if (!attachmentDir) return false;
  const resolvedCandidate = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(cwd, candidatePath);
  return isInsideDirectory(resolvedCandidate, attachmentDir);
}

function findMatchingBracketEnd(text: string): number {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function matchesPrefix(content: string, prefixes: readonly string[]): boolean {
  const trimmed = content.trimStart();
  return prefixes.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * Strips leading host-injected context blocks (bracketed metadata/history/quote headers and
 * `<forwarded_messages>` blocks) so only the requester's own input enters the safety review.
 */
export function extractUserTurnIntent(rawPrompt: string): ExtractedUserTurnIntent {
  let hadHostContextBlocks = false;
  let remaining = rawPrompt.replace(/\r\n/g, "\n");

  const strippedForwarded = remaining.replace(FORWARDED_MESSAGES_BLOCK, () => {
    hadHostContextBlocks = true;
    return "";
  });
  remaining = strippedForwarded.trimStart();

  while (remaining.startsWith("[")) {
    const endIndex = findMatchingBracketEnd(remaining);
    if (endIndex < 0) break;
    const inner = remaining.slice(1, endIndex);
    if (!matchesPrefix(inner, HOST_BRACKET_PREFIXES)) break;

    hadHostContextBlocks = true;
    let after = remaining.slice(endIndex + 1);
    const isBareContainerHeader = matchesPrefix(inner, CONTAINER_HEADER_PREFIXES)
      && !inner.includes("\n")
      && !/[:：]\s*\S/.test(inner);
    if (isBareContainerHeader && after.startsWith("\n")) {
      const rest = after.slice(1);
      if (!rest.startsWith("[")) {
        const blankSeparator = rest.indexOf("\n\n");
        if (blankSeparator >= 0) {
          after = rest.slice(blankSeparator + 2);
        }
      }
    }
    remaining = after.trimStart();
  }

  return {
    userRequest: remaining.trim(),
    hadHostContextBlocks,
  };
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
      const resolved = isAbsolute(value) ? resolve(value) : resolve(cwd, value);
      return isInsideDirectory(resolved, cwd)
        ? relative(safeRealpath(cwd), safeRealpath(resolved)).replaceAll("\\", "/") || "."
        : resolved;
    }
    return value;
  }
  if (toolName === "bash" && typeof params.command === "string") {
    const urls = [...params.command.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((match) => match[0]);
    const uniqueUrls = [...new Set(urls)];
    if (uniqueUrls.length === 1 && !/[$`{}]/.test(uniqueUrls[0]!)) {
      return uniqueUrls[0];
    }
  }
  return undefined;
}

function collectBashCommands(node: Node, out: Command[]): void {
  switch (node.type) {
    case "Statement":
      collectBashCommands(node.command, out);
      return;
    case "Command":
      out.push(node);
      return;
    case "Pipeline":
    case "AndOr":
      for (const child of node.commands) collectBashCommands(child, out);
      return;
    case "If":
      collectBashCommands(node.clause, out);
      collectBashCommands(node.then, out);
      if (node.else) collectBashCommands(node.else, out);
      return;
    case "For":
    case "Select":
    case "ArithmeticFor":
    case "Subshell":
    case "BraceGroup":
      collectBashCommands(node.body, out);
      return;
    case "While":
      collectBashCommands(node.clause, out);
      collectBashCommands(node.body, out);
      return;
    case "CompoundList":
      for (const stmt of node.commands) collectBashCommands(stmt, out);
      return;
    case "Function":
    case "Coproc":
      collectBashCommands(node.body, out);
      return;
    case "Case":
      for (const item of node.items) collectBashCommands(item.body, out);
      return;
    case "TestCommand":
    case "ArithmeticCommand":
      return;
  }
}

function classifyBashCommand(
  commandText: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  concreteTarget?: string,
): ToolSafetyClassification {
  const ast = parse(commandText);
  const commands: Command[] = [];
  for (const stmt of ast.commands) collectBashCommands(stmt, commands);

  let isExternalRead = false;
  let isExternalWrite = false;
  let destructive = BASH_DESTRUCTIVE_PATTERN.test(commandText);

  for (const command of commands) {
    const rawName = command.name?.value ?? "";
    const base = rawName.includes("/") ? rawName.slice(rawName.lastIndexOf("/") + 1) : rawName;
    const args = command.suffix.map((word) => word.value);

    if (base === "curl" || base === "wget") {
      isExternalRead = true;
      let httpMethod = "";
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        if ((arg === "-X" || arg === "--request") && args[index + 1]) {
          httpMethod = args[index + 1]!.toUpperCase();
        } else if (arg.startsWith("-X") && arg.length > 2) {
          httpMethod = arg.slice(2).toUpperCase();
        } else if (arg.startsWith("--request=")) {
          httpMethod = arg.slice("--request=".length).toUpperCase();
        }
        if (BASH_CURL_WRITE_FLAGS.has(arg) || arg.startsWith("--data=") || arg.startsWith("--form=")) {
          isExternalWrite = true;
        }
      }
      if (httpMethod === "DELETE") {
        isExternalWrite = true;
        destructive = true;
      } else if (httpMethod && httpMethod !== "GET" && httpMethod !== "HEAD") {
        isExternalWrite = true;
      }
    } else if (base === "git") {
      const subcommand = args.find((arg) => !arg.startsWith("-"));
      if (subcommand === "push") {
        isExternalWrite = true;
        if (args.some((arg) => arg === "--force" || arg === "-f" || arg === "--force-with-lease" || arg === "--delete")) {
          destructive = true;
        }
      } else if (subcommand === "fetch" || subcommand === "pull" || subcommand === "clone") {
        isExternalRead = true;
      }
    } else if (base === "npm" || base === "pnpm") {
      if (args.includes("publish")) isExternalWrite = true;
    } else if (BASH_EXTERNAL_WRITE_COMMANDS.has(base)) {
      isExternalWrite = true;
    } else if (base === "aws" || base === "kubectl" || base === "gh" || base === "glab") {
      if (args.some((arg) => /^(?:delete|rm|destroy|remove|purge)$/i.test(arg))) {
        isExternalWrite = true;
        destructive = true;
      } else if (args.some((arg) => /^(?:cp|sync|put|create|apply|patch|post|merge|close|comment|edit)$/i.test(arg))) {
        isExternalWrite = true;
      } else {
        isExternalRead = true;
      }
    }

    // Check absolute path arguments pointing outside cwd or inside attachment dir.
    for (const arg of args) {
      if (!arg.startsWith("/") || arg.startsWith("//")) continue;
      if (SAFE_SYSTEM_PATH_PREFIXES.some((prefix) => arg.startsWith(prefix))) continue;
      if (isAttachmentPath(arg, cwd, env) || !isInsideDirectory(arg, cwd)) {
        isExternalRead = true;
      }
    }
  }

  if (isExternalWrite) {
    return {
      category: destructive ? "external-write-destructive" : "external-write-routine",
      actionKind: destructive ? "destructive" : "routine",
      isExternalRead,
      isExternalWrite: true,
      concreteTarget,
    };
  }
  if (isExternalRead) {
    return {
      category: "external-read",
      actionKind: destructive ? "destructive" : "routine",
      isExternalRead: true,
      isExternalWrite: false,
      concreteTarget,
    };
  }
  return {
    category: "box-internal",
    actionKind: destructive ? "destructive" : "routine",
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

function buildApprovalKey(turnId: number, toolName: string, target: string): string {
  return JSON.stringify([turnId, toolName, target.trim(), "routine"]);
}

/** Per-turn state tracking user intent, newly written scripts, external read taint, and bounded grants. */
export class TurnSafetyState {
  private turnId = 0;
  private userRequest = "";
  private hadHostContextBlocks = false;
  private readonly newlyWrittenPaths = new Set<string>();
  private taintedByExternalRead = false;
  private readonly externalReadSources: string[] = [];
  private readonly boundedApprovals = new Set<string>();

  beginTurn(rawPrompt: string): void {
    this.turnId += 1;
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
    return this.boundedApprovals.has(buildApprovalKey(this.turnId, request.toolName, target));
  }

  recordBoundedApproval(request: BoundedApprovalRequest): boolean {
    if (request.actionKind !== "routine" || request.degradedFromFailure) return false;
    const target = request.target?.trim();
    if (!target) return false;
    this.boundedApprovals.add(buildApprovalKey(this.turnId, request.toolName, target));
    return true;
  }

  reset(): void {
    this.turnId += 1;
    this.userRequest = "";
    this.hadHostContextBlocks = false;
    this.newlyWrittenPaths.clear();
    this.taintedByExternalRead = false;
    this.externalReadSources.length = 0;
    this.boundedApprovals.clear();
  }
}
