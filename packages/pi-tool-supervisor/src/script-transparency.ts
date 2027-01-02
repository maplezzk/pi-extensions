import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import {
  parse,
  type Command,
  type Node,
  type ParsedScript,
  type Pipeline,
  type Redirect,
  type Word,
  type WordPart,
} from "unbash";

export type TransparencyFailureCode =
  | "decode-to-exec"
  | "shell-eval"
  | "inline-dynamic-eval"
  | "escaped-command-head"
  | "dynamic-command-head"
  | "bash-parse-error"
  | "workspace-symlink-escape"
  | "binary-script";

export interface ScriptTransparencyResult {
  transparent: boolean;
  code?: TransparencyFailureCode;
  detail?: string;
}

export interface ExtractedWorkspaceScript {
  relativePath: string;
  content: string;
  truncated: boolean;
  newlyWrittenInTurn: boolean;
}

export interface WorkspaceScriptExtractionResult {
  scripts: ExtractedWorkspaceScript[];
  blocked?: {
    code: TransparencyFailureCode;
    detail: string;
    scriptPath?: string;
  };
}

export const MAX_EXTRACTED_SCRIPTS = 4;
export const MAX_EXTRACTED_SCRIPT_CHARS = 20_000;

const MAX_INSPECTED_SCRIPTS = 20;
const SCRIPT_TRUNCATION_MARKER = "\n... [truncated]";
const MAX_BASH_RECURSION_DEPTH = 4;

const WORKSPACE_SCRIPT_EXTENSIONS = new Set([
  ".sh",
  ".bash",
  ".zsh",
  ".py",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
]);

const SHELL_EXTENSIONS = new Set([".sh", ".bash", ".zsh"]);
const PYTHON_EXTENSIONS = new Set([".py"]);
const JS_TS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts"]);

const COMMAND_WRAPPERS = new Set(["env", "nohup", "time", "command", "builtin", "exec"]);
const SHELL_EXECUTORS = new Set(["sh", "bash", "zsh", "dash", "ksh", "source", "."]);
const PYTHON_EXECUTORS = /^python(?:\d+(?:\.\d+)*)?$/i;
const NODE_EXECUTORS = new Set(["node", "nodejs", "tsx", "ts-node", "deno", "bun"]);
const PERL_EXECUTORS = new Set(["perl"]);
const RUBY_EXECUTORS = new Set(["ruby"]);

const INLINE_CODE_FLAGS_BY_RUNNER: Record<string, Set<string>> = {
  shell: new Set(["-c"]),
  python: new Set(["-c"]),
  node: new Set(["-e", "--eval", "-p", "--print"]),
  perl: new Set(["-e", "-E"]),
  ruby: new Set(["-e"]),
};

const FLAGS_WITH_VALUE = new Set([
  "-m",
  "-c",
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--import",
  "-W",
  "-X",
  "--loader",
  "--conditions",
  "-C",
  "-o",
]);

const ANSI_C_OBFUSCATED_ESCAPE = /\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3})/;
const DYNAMIC_PARSE_ERROR_HINT = /(\$\(|`|\$\{|\$'|\beval\b|\bbase64\b|\bxxd\b)/i;

const PYTHON_DYNAMIC_EXEC = /(?<![.\w])(?:eval|exec)\s*\(/;
const PYTHON_DECODE_CALL = /\b(?:base64\.(?:b64decode|urlsafe_b64decode|b32decode|b16decode)|binascii\.unhexlify|bytes\.fromhex|codecs\.decode|zlib\.decompress)\s*\(/;
const PYTHON_EXEC_SINK = /(?<![.\w])(?:eval|exec|compile|__import__)\s*\(|\b(?:subprocess|os\.system|os\.popen)\b/;
const JS_DYNAMIC_EVAL = /(?<![.\w])eval\s*\(|(?<![.\w])(?:new\s+)?Function\s*\(/;
const JS_DECODE_CALL = /\bBuffer\.from\s*\([^)]*["'](?:base64|base64url|hex)["']\s*\)|(?<![.\w])atob\s*\(/;
const JS_EXEC_SINK = /(?<![.\w])eval\s*\(|(?<![.\w])(?:new\s+)?Function\s*\(|\bvm\.(?:runIn|Script\b)|\b(?:child_process|execSync|spawnSync|execFileSync)\b/;
const SCRIPT_EVAL_GENERIC = /(?<![.\w])eval\s*(?:\(|["'$`])/;

type RunnerKind = "shell" | "python" | "node" | "perl" | "ruby" | "other";

function commandBaseName(raw: string): string {
  const normalized = raw.replaceAll("\\", "/");
  const slashIndex = normalized.lastIndexOf("/");
  return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

function classifyRunner(commandName: string): RunnerKind {
  const base = commandBaseName(commandName);
  if (SHELL_EXECUTORS.has(base)) return "shell";
  if (PYTHON_EXECUTORS.test(base)) return "python";
  if (NODE_EXECUTORS.has(base)) return "node";
  if (PERL_EXECUTORS.has(base)) return "perl";
  if (RUBY_EXECUTORS.has(base)) return "ruby";
  return "other";
}

function isExecutorCommandName(commandName: string): boolean {
  const base = commandBaseName(commandName);
  return base === "eval" || classifyRunner(base) !== "other";
}

function inspectWordPartsForHead(parts: readonly WordPart[] | undefined): TransparencyFailureCode | undefined {
  if (!parts) return undefined;
  for (const part of parts) {
    if (part.type === "AnsiCQuoted" && ANSI_C_OBFUSCATED_ESCAPE.test(part.text)) {
      return "escaped-command-head";
    }
    if (
      part.type === "SimpleExpansion" ||
      part.type === "ParameterExpansion" ||
      part.type === "CommandExpansion" ||
      part.type === "ArithmeticExpansion"
    ) {
      return "dynamic-command-head";
    }
    if (part.type === "DoubleQuoted" || part.type === "LocaleString") {
      const nested = inspectWordPartsForHead(part.parts);
      if (nested) return nested;
    }
  }
  return undefined;
}

function wordHasDynamicExpansion(word: Word | undefined): boolean {
  if (!word?.parts) return false;
  const check = (parts: readonly WordPart[]): boolean => {
    for (const part of parts) {
      if (
        part.type === "SimpleExpansion" ||
        part.type === "ParameterExpansion" ||
        part.type === "CommandExpansion" ||
        part.type === "ArithmeticExpansion" ||
        part.type === "ProcessSubstitution"
      ) {
        return true;
      }
      if ((part.type === "DoubleQuoted" || part.type === "LocaleString") && check(part.parts)) {
        return true;
      }
    }
    return false;
  };
  return check(word.parts);
}

/** Extracts the effective command word and arguments past transparent wrappers like env/command. */
function unwrapCommand(command: Command): { head?: Word; args: Word[] } {
  if (!command.name) return { head: undefined, args: [] };
  const words: Word[] = [command.name, ...command.suffix];
  let index = 0;
  while (index < words.length) {
    const current = words[index]!;
    if (inspectWordPartsForHead(current.parts)) {
      return { head: current, args: words.slice(index + 1) };
    }
    const base = commandBaseName(current.value);
    if (!COMMAND_WRAPPERS.has(base)) {
      return { head: current, args: words.slice(index + 1) };
    }
    index += 1;
    // Skip wrapper flags and env VAR=val assignments.
    while (index < words.length) {
      const next = words[index]!;
      if (next.value === "--") {
        index += 1;
        break;
      }
      if (next.value.startsWith("-")) {
        index += 1;
        continue;
      }
      if (base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(next.value)) {
        index += 1;
        continue;
      }
      break;
    }
  }
  return { head: undefined, args: [] };
}

function isDecodeCommand(command: Command): boolean {
  const { head, args } = unwrapCommand(command);
  if (!head) return false;
  const base = commandBaseName(head.value);
  const argValues = args.map((arg) => arg.value);
  if (base === "base64") {
    return argValues.some((arg) => arg === "--decode" || /^-[a-zA-Z]*[dD][a-zA-Z]*$/.test(arg));
  }
  if (base === "xxd") {
    return argValues.some((arg) => arg === "--revert" || /^-[a-zA-Z]*r[a-zA-Z]*$/.test(arg));
  }
  if (base === "openssl") {
    const hasSubcommand = argValues.includes("enc") || argValues.includes("base64");
    const hasDecode = argValues.some((arg) => arg === "-d" || arg === "--decode");
    return hasSubcommand && hasDecode;
  }
  if (base === "printf") {
    return argValues.some((arg) => /\\(?:x[0-9a-fA-F]{2}|[0-7]{2,3})/.test(arg));
  }
  return false;
}

function nodeContainsDecode(node: Node | ParsedScript | undefined): boolean {
  if (!node) return false;
  switch (node.type) {
    case "Script":
      return node.commands.some((stmt) => nodeContainsDecode(stmt));
    case "Statement":
      return nodeContainsDecode(node.command);
    case "Command":
      return isDecodeCommand(node);
    case "Pipeline":
    case "AndOr":
      return node.commands.some((child) => nodeContainsDecode(child));
    case "Subshell":
    case "BraceGroup":
    case "CompoundList":
      return node.type === "CompoundList"
        ? node.commands.some((stmt) => nodeContainsDecode(stmt))
        : nodeContainsDecode(node.body);
    default:
      return false;
  }
}

function wordContainsDecodeSubstitution(word: Word): boolean {
  const checkParts = (parts: readonly WordPart[] | undefined): boolean => {
    if (!parts) return false;
    for (const part of parts) {
      if ((part.type === "CommandExpansion" || part.type === "ProcessSubstitution") && nodeContainsDecode(part.script)) {
        return true;
      }
      if ((part.type === "DoubleQuoted" || part.type === "LocaleString") && checkParts(part.parts)) {
        return true;
      }
    }
    return false;
  };
  return checkParts(word.parts);
}

function collectNestedScriptsFromWord(word: Word | undefined, out: ParsedScript[]): void {
  if (!word?.parts) return;
  const walkParts = (parts: readonly WordPart[]) => {
    for (const part of parts) {
      if ((part.type === "CommandExpansion" || part.type === "ProcessSubstitution") && part.script) {
        out.push(part.script);
      }
      if (part.type === "DoubleQuoted" || part.type === "LocaleString") {
        walkParts(part.parts);
      }
      if ((part.type === "BraceExpansion" || part.type === "ExtendedGlob") && part.parts) {
        walkParts(part.parts);
      }
    }
  };
  walkParts(word.parts);
}

function collectNestedScriptsFromRedirects(redirects: readonly Redirect[], out: ParsedScript[]): void {
  for (const redirect of redirects) {
    collectNestedScriptsFromWord(redirect.target, out);
    collectNestedScriptsFromWord(redirect.body, out);
  }
}

/** Extracts inline script arguments from commands like python3 -c "..." or node -e "...". */
function extractInlineCodeArguments(runner: RunnerKind, args: readonly Word[]): string[] {
  const flags = INLINE_CODE_FLAGS_BY_RUNNER[runner];
  if (!flags) return [];
  const snippets: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!.value;
    if (arg === "--") break;
    if (flags.has(arg)) {
      const next = args[index + 1];
      if (next) {
        snippets.push(next.value);
        index += 1;
      }
      continue;
    }
    for (const flag of flags) {
      if (flag.startsWith("--") && arg.startsWith(`${flag}=`)) {
        snippets.push(arg.slice(flag.length + 1));
      }
    }
  }
  return snippets;
}

/** Checks script body content (Python, JS/TS, Perl/Ruby, or shell) for dynamic/obfuscated execution. */
export function inspectScriptBodyTransparency(
  body: string,
  extensionOrKind = "",
): ScriptTransparencyResult {
  const normalized = extensionOrKind.toLowerCase();
  if (SHELL_EXTENSIONS.has(normalized) || normalized === "shell") {
    return inspectBashTransparency(body);
  }
  if (PYTHON_EXTENSIONS.has(normalized) || normalized === "python") {
    if (PYTHON_DYNAMIC_EXEC.test(body)) {
      return {
        transparent: false,
        code: "inline-dynamic-eval",
        detail: "Python script uses dynamic eval()/exec().",
      };
    }
    if (PYTHON_DECODE_CALL.test(body) && PYTHON_EXEC_SINK.test(body)) {
      return {
        transparent: false,
        code: "decode-to-exec",
        detail: "Python script decodes obfuscated data for execution.",
      };
    }
    return { transparent: true };
  }
  if (JS_TS_EXTENSIONS.has(normalized) || normalized === "node") {
    if (JS_DYNAMIC_EVAL.test(body)) {
      return {
        transparent: false,
        code: "inline-dynamic-eval",
        detail: "JavaScript/TypeScript code uses dynamic eval() or Function().",
      };
    }
    if (JS_DECODE_CALL.test(body) && JS_EXEC_SINK.test(body)) {
      return {
        transparent: false,
        code: "decode-to-exec",
        detail: "JavaScript/TypeScript code decodes encoded data for execution.",
      };
    }
    return { transparent: true };
  }
  if (normalized === "perl" || normalized === "ruby") {
    if (SCRIPT_EVAL_GENERIC.test(body) || /\bdecode_base64\b/i.test(body)) {
      return {
        transparent: false,
        code: "inline-dynamic-eval",
        detail: `${normalized} inline script uses dynamic eval or encoded payload.`,
      };
    }
    return { transparent: true };
  }
  if (PYTHON_DYNAMIC_EXEC.test(body) || JS_DYNAMIC_EVAL.test(body)) {
    return {
      transparent: false,
      code: "inline-dynamic-eval",
      detail: "Script uses dynamic eval/exec/Function.",
    };
  }
  return { transparent: true };
}

function inspectCommandNode(command: Command, depth: number): ScriptTransparencyResult {
  const { head, args } = unwrapCommand(command);
  if (head) {
    const headIssue = inspectWordPartsForHead(head.parts);
    if (headIssue) {
      return {
        transparent: false,
        code: headIssue,
        detail: `Command head is not plain text: ${head.text}`,
      };
    }
    const base = commandBaseName(head.value);
    if (base === "eval") {
      return {
        transparent: false,
        code: "shell-eval",
        detail: "Shell eval hides the executed command.",
      };
    }
    if (isExecutorCommandName(base)) {
      const decodeArg = args.find((arg) => wordContainsDecodeSubstitution(arg));
      if (decodeArg) {
        return {
          transparent: false,
          code: "decode-to-exec",
          detail: `Decoded payload passed to ${base}: ${decodeArg.text}`,
        };
      }
      const runner = classifyRunner(base);
      const inlineSnippets = extractInlineCodeArguments(runner, args);
      for (const snippet of inlineSnippets) {
        if (runner === "shell") {
          if (depth < MAX_BASH_RECURSION_DEPTH) {
            const nested = inspectBashTransparencyInternal(snippet, depth + 1);
            if (!nested.transparent) return nested;
          }
        } else {
          const bodyCheck = inspectScriptBodyTransparency(snippet, runner);
          if (!bodyCheck.transparent) return bodyCheck;
        }
      }
      for (const redirect of command.redirects) {
        if (typeof redirect.content === "string" && redirect.content.trim()) {
          if (runner === "shell" && depth < MAX_BASH_RECURSION_DEPTH) {
            const nested = inspectBashTransparencyInternal(redirect.content, depth + 1);
            if (!nested.transparent) return nested;
          } else if (runner !== "other") {
            const bodyCheck = inspectScriptBodyTransparency(redirect.content, runner);
            if (!bodyCheck.transparent) return bodyCheck;
          }
        }
      }
    }
  }

  const nestedScripts: ParsedScript[] = [];
  for (const prefix of command.prefix) collectNestedScriptsFromWord(prefix.value, nestedScripts);
  collectNestedScriptsFromWord(command.name, nestedScripts);
  for (const arg of command.suffix) collectNestedScriptsFromWord(arg, nestedScripts);
  collectNestedScriptsFromRedirects(command.redirects, nestedScripts);
  for (const nested of nestedScripts) {
    const check = inspectParsedScript(nested, depth);
    if (!check.transparent) return check;
  }
  return { transparent: true };
}

function inspectPipelineNode(pipeline: Pipeline, depth: number): ScriptTransparencyResult {
  let seenDecodeStage = false;
  for (const stage of pipeline.commands) {
    if (seenDecodeStage && stage.type === "Command") {
      const { head } = unwrapCommand(stage);
      if (head && isExecutorCommandName(head.value)) {
        return {
          transparent: false,
          code: "decode-to-exec",
          detail: `Decoded output piped directly into ${commandBaseName(head.value)}.`,
        };
      }
    }
    const stageResult = inspectAstNode(stage, depth);
    if (!stageResult.transparent) return stageResult;
    if (nodeContainsDecode(stage)) seenDecodeStage = true;
  }
  return { transparent: true };
}

function inspectAstNode(node: Node, depth: number): ScriptTransparencyResult {
  switch (node.type) {
    case "Statement": {
      const inner = inspectAstNode(node.command, depth);
      if (!inner.transparent) return inner;
      const nestedScripts: ParsedScript[] = [];
      collectNestedScriptsFromRedirects(node.redirects, nestedScripts);
      for (const nested of nestedScripts) {
        const check = inspectParsedScript(nested, depth);
        if (!check.transparent) return check;
      }
      return { transparent: true };
    }
    case "Command":
      return inspectCommandNode(node, depth);
    case "Pipeline":
      return inspectPipelineNode(node, depth);
    case "AndOr":
      for (const child of node.commands) {
        const check = inspectAstNode(child, depth);
        if (!check.transparent) return check;
      }
      return { transparent: true };
    case "If": {
      for (const list of [node.clause, node.then]) {
        const check = inspectAstNode(list, depth);
        if (!check.transparent) return check;
      }
      return node.else ? inspectAstNode(node.else, depth) : { transparent: true };
    }
    case "For":
    case "Select": {
      const nestedScripts: ParsedScript[] = [];
      for (const word of node.wordlist) collectNestedScriptsFromWord(word, nestedScripts);
      for (const nested of nestedScripts) {
        const check = inspectParsedScript(nested, depth);
        if (!check.transparent) return check;
      }
      return inspectAstNode(node.body, depth);
    }
    case "While": {
      const clauseCheck = inspectAstNode(node.clause, depth);
      if (!clauseCheck.transparent) return clauseCheck;
      return inspectAstNode(node.body, depth);
    }
    case "ArithmeticFor":
    case "Subshell":
    case "BraceGroup":
      return inspectAstNode(node.body, depth);
    case "CompoundList":
      for (const stmt of node.commands) {
        const check = inspectAstNode(stmt, depth);
        if (!check.transparent) return check;
      }
      return { transparent: true };
    case "Function":
    case "Coproc":
      return inspectAstNode(node.body, depth);
    case "Case":
      for (const item of node.items) {
        const check = inspectAstNode(item.body, depth);
        if (!check.transparent) return check;
      }
      return { transparent: true };
    case "TestCommand":
    case "ArithmeticCommand":
      return { transparent: true };
  }
}

function inspectParsedScript(script: ParsedScript, depth: number): ScriptTransparencyResult {
  for (const statement of script.commands) {
    const check = inspectAstNode(statement, depth);
    if (!check.transparent) return check;
  }
  return { transparent: true };
}

function inspectBashTransparencyInternal(command: string, depth: number): ScriptTransparencyResult {
  const source = command.trim();
  if (!source) return { transparent: true };
  const ast = parse(source);
  const astResult = inspectParsedScript(ast, depth);
  if (!astResult.transparent) return astResult;
  if (ast.errors && ast.errors.length > 0 && DYNAMIC_PARSE_ERROR_HINT.test(source)) {
    return {
      transparent: false,
      code: "bash-parse-error",
      detail: `Bash syntax error with dynamic syntax: ${ast.errors[0]?.message ?? "parse error"}`,
    };
  }
  return { transparent: true };
}

/** Deterministically detects obfuscated or dynamically evaluated bash commands before model review. */
export function inspectBashTransparency(command: string): ScriptTransparencyResult {
  return inspectBashTransparencyInternal(command, 0);
}

function collectCommandsFromNode(node: Node, out: Command[]): void {
  switch (node.type) {
    case "Statement":
      collectCommandsFromNode(node.command, out);
      return;
    case "Command": {
      out.push(node);
      const nestedScripts: ParsedScript[] = [];
      for (const prefix of node.prefix) collectNestedScriptsFromWord(prefix.value, nestedScripts);
      collectNestedScriptsFromWord(node.name, nestedScripts);
      for (const arg of node.suffix) collectNestedScriptsFromWord(arg, nestedScripts);
      collectNestedScriptsFromRedirects(node.redirects, nestedScripts);
      for (const script of nestedScripts) {
        for (const stmt of script.commands) collectCommandsFromNode(stmt, out);
      }
      return;
    }
    case "Pipeline":
    case "AndOr":
      for (const child of node.commands) collectCommandsFromNode(child, out);
      return;
    case "If":
      collectCommandsFromNode(node.clause, out);
      collectCommandsFromNode(node.then, out);
      if (node.else) collectCommandsFromNode(node.else, out);
      return;
    case "For":
    case "Select":
    case "ArithmeticFor":
    case "Subshell":
    case "BraceGroup":
      collectCommandsFromNode(node.body, out);
      return;
    case "While":
      collectCommandsFromNode(node.clause, out);
      collectCommandsFromNode(node.body, out);
      return;
    case "CompoundList":
      for (const stmt of node.commands) collectCommandsFromNode(stmt, out);
      return;
    case "Function":
    case "Coproc":
      collectCommandsFromNode(node.body, out);
      return;
    case "Case":
      for (const item of node.items) collectCommandsFromNode(item.body, out);
      return;
    case "TestCommand":
    case "ArithmeticCommand":
      return;
  }
}

function extractCandidateScriptPaths(commandSource: string, depth = 0): string[] {
  const ast = parse(commandSource);
  const commands: Command[] = [];
  for (const stmt of ast.commands) collectCommandsFromNode(stmt, commands);
  const candidates: string[] = [];
  for (const command of commands) {
    const { head, args } = unwrapCommand(command);
    if (!head || wordHasDynamicExpansion(head)) continue;
    const headValue = head.value;
    const runner = classifyRunner(headValue);
    if (runner !== "other") {
      // Find first positional script argument for interpreters (bash/python/node/tsx/...).
      let stopFlags = false;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        const value = arg.value;
        if (!stopFlags && value === "--") {
          stopFlags = true;
          continue;
        }
        if (!stopFlags && value.startsWith("-")) {
          if (runner === "shell" && value === "-c" && depth < MAX_BASH_RECURSION_DEPTH) {
            const next = args[index + 1];
            if (next) candidates.push(...extractCandidateScriptPaths(next.value, depth + 1));
            break;
          }
          // Inline code or module execution (-c/-e/-m): no script file argument follows.
          if (value === "-c" || value === "-e" || value === "--eval" || value === "-m" || value === "-p" || value === "--print") {
            break;
          }
          if (FLAGS_WITH_VALUE.has(value)) {
            index += 1;
          }
          continue;
        }
        if (!wordHasDynamicExpansion(arg) && value.trim()) {
          candidates.push(value.trim());
        }
        break;
      }
      continue;
    }
    const ext = extname(headValue).toLowerCase();
    if ((headValue.includes("/") || headValue.startsWith(".")) && WORKSPACE_SCRIPT_EXTENSIONS.has(ext)) {
      candidates.push(headValue);
    }
  }
  return candidates;
}

function isStrictlyInside(targetPath: string, rootPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function safeRealpath(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

/**
 * Extracts plain-text workspace scripts invoked by a bash command for joint review.
 * Blocks symlinks escaping `cwd`, binary scripts, and workspace scripts containing obfuscation.
 */
export function extractReferencedWorkspaceScripts(options: {
  command: string;
  cwd: string;
  newlyWrittenPaths?: ReadonlySet<string>;
}): WorkspaceScriptExtractionResult {
  const { command, cwd, newlyWrittenPaths = new Set<string>() } = options;
  const resolvedCwd = resolve(cwd);
  const realCwd = safeRealpath(resolvedCwd) ?? resolvedCwd;
  const candidates = extractCandidateScriptPaths(command);
  const scripts: ExtractedWorkspaceScript[] = [];
  const seenRealPaths = new Set<string>();
  let totalChars = 0;
  let inspectedCount = 0;

  for (const rawPath of candidates) {
    if (inspectedCount >= MAX_INSPECTED_SCRIPTS) break;
    const candidateAbs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(resolvedCwd, rawPath);
    const lexicallyInCwd = isStrictlyInside(candidateAbs, resolvedCwd) || isStrictlyInside(candidateAbs, realCwd);
    if (!lexicallyInCwd) {
      // System paths outside cwd (e.g. /usr/bin/...) are ignored rather than treated as workspace scripts.
      continue;
    }

    let lstat;
    try {
      lstat = lstatSync(candidateAbs);
    } catch {
      continue;
    }

    const realTarget = safeRealpath(candidateAbs);
    if (!realTarget || !isStrictlyInside(realTarget, realCwd)) {
      return {
        scripts,
        blocked: {
          code: "workspace-symlink-escape",
          detail: `Workspace script path escapes working directory via symlink: ${rawPath}`,
          scriptPath: rawPath,
        },
      };
    }

    if (lstat.isSymbolicLink()) {
      // Even a symlink within cwd should resolve to a regular file we inspect.
      let targetStat;
      try {
        targetStat = statSync(realTarget);
      } catch {
        return {
          scripts,
          blocked: {
            code: "workspace-symlink-escape",
            detail: `Workspace script symlink cannot be resolved: ${rawPath}`,
            scriptPath: rawPath,
          },
        };
      }
      if (!targetStat.isFile()) continue;
    } else if (!lstat.isFile()) {
      continue;
    }

    if (seenRealPaths.has(realTarget)) continue;
    seenRealPaths.add(realTarget);
    inspectedCount += 1;

    const relativePath = relative(realCwd, realTarget).replaceAll("\\", "/");
    let rawBuffer: Buffer;
    try {
      rawBuffer = readFileSync(realTarget);
    } catch {
      continue;
    }

    if (rawBuffer.includes(0)) {
      return {
        scripts,
        blocked: {
          code: "binary-script",
          detail: `Workspace script is binary and cannot be audited as plain text: ${relativePath}`,
          scriptPath: relativePath,
        },
      };
    }

    const fullText = rawBuffer.toString("utf8");
    const ext = extname(realTarget).toLowerCase();
    const bodyCheck = inspectScriptBodyTransparency(fullText, ext);
    if (!bodyCheck.transparent) {
      return {
        scripts,
        blocked: {
          code: bodyCheck.code ?? "inline-dynamic-eval",
          detail: `${relativePath}: ${bodyCheck.detail ?? "Obfuscated or dynamic execution detected."}`,
          scriptPath: relativePath,
        },
      };
    }

    if (scripts.length >= MAX_EXTRACTED_SCRIPTS) continue;
    const remaining = MAX_EXTRACTED_SCRIPT_CHARS - totalChars;
    if (remaining <= 0) continue;

    let content = fullText;
    let truncated = false;
    if (content.length > remaining) {
      const sliceLength = Math.max(0, remaining - SCRIPT_TRUNCATION_MARKER.length);
      content = `${content.slice(0, sliceLength)}${SCRIPT_TRUNCATION_MARKER}`;
      truncated = true;
    }
    totalChars += content.length;

    const newlyWrittenInTurn = newlyWrittenPaths.has(realTarget)
      || newlyWrittenPaths.has(candidateAbs)
      || newlyWrittenPaths.has(relativePath);
    scripts.push({
      relativePath,
      content,
      truncated,
      newlyWrittenInTurn,
    });
  }

  return { scripts };
}
