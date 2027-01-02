import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parse,
  type Command,
  type Node,
  type ParsedScript,
  type Pipeline,
  type Word,
  type WordPart,
} from "unbash";
import {
  classifyBashRunner,
  collectCommandsAndRedirects,
  collectNestedScriptsFromArithmetic,
  collectNestedScriptsFromCommand,
  collectNestedScriptsFromRedirects,
  collectNestedScriptsFromTestExpression,
  collectNestedScriptsFromWord,
  commandBaseName,
  extractInlineCodeArguments,
  MAX_BASH_RECURSION_DEPTH,
  unwrapBashCommand,
  wordHasDynamicExpansion,
} from "./bash-ast-utils.ts";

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

const NODE_PRELOAD_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader"]);
const INPUT_REDIRECT_OPERATORS = new Set(["<", "<>"]);

const ANSI_C_OBFUSCATED_ESCAPE = /\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3})/;
const DYNAMIC_PARSE_ERROR_HINT = /(\$\(|`|\$\{|\$'|\beval\b|\bbase64\b|\bxxd\b)/i;

const PYTHON_DYNAMIC_EXEC = /(?<![.\w])(?:eval|exec)\s*\(/;
const PYTHON_DECODE_CALL = /\b(?:base64\.(?:b64decode|urlsafe_b64decode|b32decode|b16decode)|binascii\.unhexlify|bytes\.fromhex|codecs\.decode|zlib\.decompress)\s*\(/;
const PYTHON_EXEC_SINK = /(?<![.\w])(?:eval|exec|compile|__import__)\s*\(|\b(?:subprocess|os\.system|os\.popen)\b/;
const JS_DYNAMIC_EVAL = /(?<![.\w])eval\s*\(|(?<![.\w])(?:new\s+)?Function\s*\(/;
const JS_DECODE_CALL = /\bBuffer\.from\s*\([^)]*["'](?:base64|base64url|hex)["']\s*\)|(?<![.\w])atob\s*\(/;
const JS_EXEC_SINK = /(?<![.\w])eval\s*\(|(?<![.\w])(?:new\s+)?Function\s*\(|\bvm\.(?:runIn|Script\b)|\b(?:child_process|execSync|spawnSync|execFileSync)\b/;
const SCRIPT_EVAL_GENERIC = /(?<![.\w])eval(?:\s*\(|\s+\S)/;

function isExecutorCommandName(commandName: string): boolean {
  const base = commandBaseName(commandName);
  return base === "eval" || classifyBashRunner(base) !== "other";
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

function isDecodeCommand(command: Command): boolean {
  const { head, args } = unwrapBashCommand(command, (word) => Boolean(inspectWordPartsForHead(word.parts)));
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
      return nodeContainsDecode(node.body);
    case "CompoundList":
      return node.commands.some((stmt) => nodeContainsDecode(stmt));
    default:
      return false;
  }
}

function wordContainsDecodeSubstitution(word: Word): boolean {
  const nested: ParsedScript[] = [];
  collectNestedScriptsFromWord(word, nested);
  return nested.some((script) => nodeContainsDecode(script));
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
  const { head, args, envSplitStrings } = unwrapBashCommand(
    command,
    (word) => Boolean(inspectWordPartsForHead(word.parts)),
  );

  for (const splitString of envSplitStrings) {
    const nested = inspectBashTransparencyInternal(splitString, depth + 1);
    if (!nested.transparent) return nested;
  }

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
      const runner = classifyBashRunner(base);
      const { snippets } = extractInlineCodeArguments(runner, args);
      for (const snippet of snippets) {
        if (runner === "shell") {
          const nested = inspectBashTransparencyInternal(snippet, depth + 1);
          if (!nested.transparent) return nested;
        } else {
          const bodyCheck = inspectScriptBodyTransparency(snippet, runner);
          if (!bodyCheck.transparent) return bodyCheck;
        }
      }
      for (const redirect of command.redirects) {
        if (typeof redirect.content === "string" && redirect.content.trim()) {
          if (runner === "shell") {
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
  collectNestedScriptsFromCommand(command, nestedScripts);
  for (const nested of nestedScripts) {
    const check = inspectParsedScript(nested, depth + 1);
    if (!check.transparent) return check;
  }
  return { transparent: true };
}

function inspectPipelineNode(pipeline: Pipeline, depth: number): ScriptTransparencyResult {
  let seenDecodeStage = false;
  for (const stage of pipeline.commands) {
    if (seenDecodeStage && stage.type === "Command") {
      const { head } = unwrapBashCommand(stage, (word) => Boolean(inspectWordPartsForHead(word.parts)));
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
  if (depth > MAX_BASH_RECURSION_DEPTH) {
    return {
      transparent: false,
      code: "bash-parse-error",
      detail: "Bash nesting exceeded maximum safe inspection depth.",
    };
  }
  switch (node.type) {
    case "Statement": {
      const inner = inspectAstNode(node.command, depth);
      if (!inner.transparent) return inner;
      const nestedScripts: ParsedScript[] = [];
      collectNestedScriptsFromRedirects(node.redirects, nestedScripts);
      for (const nested of nestedScripts) {
        const check = inspectParsedScript(nested, depth + 1);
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
        const check = inspectParsedScript(nested, depth + 1);
        if (!check.transparent) return check;
      }
      return inspectAstNode(node.body, depth);
    }
    case "While": {
      const clauseCheck = inspectAstNode(node.clause, depth);
      if (!clauseCheck.transparent) return clauseCheck;
      return inspectAstNode(node.body, depth);
    }
    case "ArithmeticFor": {
      const nestedScripts: ParsedScript[] = [];
      collectNestedScriptsFromArithmetic(node.initialize, nestedScripts);
      collectNestedScriptsFromArithmetic(node.test, nestedScripts);
      collectNestedScriptsFromArithmetic(node.update, nestedScripts);
      for (const nested of nestedScripts) {
        const check = inspectParsedScript(nested, depth + 1);
        if (!check.transparent) return check;
      }
      return inspectAstNode(node.body, depth);
    }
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
    case "Coproc": {
      const nestedScripts: ParsedScript[] = [];
      collectNestedScriptsFromRedirects(node.redirects, nestedScripts);
      for (const nested of nestedScripts) {
        const check = inspectParsedScript(nested, depth + 1);
        if (!check.transparent) return check;
      }
      return inspectAstNode(node.body, depth);
    }
    case "Case": {
      const nestedScripts: ParsedScript[] = [];
      collectNestedScriptsFromWord(node.word, nestedScripts);
      for (const item of node.items) {
        for (const pattern of item.pattern) collectNestedScriptsFromWord(pattern, nestedScripts);
        const bodyCheck = inspectAstNode(item.body, depth);
        if (!bodyCheck.transparent) return bodyCheck;
      }
      for (const nested of nestedScripts) {
        const check = inspectParsedScript(nested, depth + 1);
        if (!check.transparent) return check;
      }
      return { transparent: true };
    }
    case "TestCommand": {
      const nestedScripts: ParsedScript[] = [];
      collectNestedScriptsFromTestExpression(node.expression, nestedScripts);
      for (const nested of nestedScripts) {
        const check = inspectParsedScript(nested, depth + 1);
        if (!check.transparent) return check;
      }
      return { transparent: true };
    }
    case "ArithmeticCommand": {
      const nestedScripts: ParsedScript[] = [];
      collectNestedScriptsFromArithmetic(node.expression, nestedScripts);
      for (const nested of nestedScripts) {
        const check = inspectParsedScript(nested, depth + 1);
        if (!check.transparent) return check;
      }
      return { transparent: true };
    }
  }
}

function inspectParsedScript(script: ParsedScript, depth: number): ScriptTransparencyResult {
  if (depth > MAX_BASH_RECURSION_DEPTH) {
    return {
      transparent: false,
      code: "bash-parse-error",
      detail: "Bash nesting exceeded maximum safe inspection depth.",
    };
  }
  for (const statement of script.commands) {
    const check = inspectAstNode(statement, depth);
    if (!check.transparent) return check;
  }
  return { transparent: true };
}

function inspectBashTransparencyInternal(command: string, depth: number): ScriptTransparencyResult {
  if (depth > MAX_BASH_RECURSION_DEPTH) {
    return {
      transparent: false,
      code: "bash-parse-error",
      detail: "Bash nesting exceeded maximum safe inspection depth.",
    };
  }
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

function normalizeScriptSpecifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function extractCandidateScriptPaths(
  commandSource: string,
  depth = 0,
): { paths: string[]; depthExceeded: boolean } {
  if (depth > MAX_BASH_RECURSION_DEPTH) {
    return { paths: [], depthExceeded: true };
  }
  const ast = parse(commandSource);
  const commands: Command[] = [];
  collectCommandsAndRedirects(ast, commands, []);
  const candidates: string[] = [];

  for (const command of commands) {
    const { head, args, envSplitStrings } = unwrapBashCommand(command);
    for (const splitString of envSplitStrings) {
      const nested = extractCandidateScriptPaths(splitString, depth + 1);
      if (nested.depthExceeded) return { paths: candidates, depthExceeded: true };
      candidates.push(...nested.paths);
    }
    if (!head || wordHasDynamicExpansion(head)) continue;
    const headValue = head.value;
    const runner = classifyBashRunner(headValue);

    if (runner !== "other") {
      // Input redirections feeding an interpreter (e.g. `bash < script.sh`, `python3 < run.py`).
      for (const redirect of command.redirects) {
        if (INPUT_REDIRECT_OPERATORS.has(redirect.operator) && redirect.target && !wordHasDynamicExpansion(redirect.target)) {
          const targetPath = normalizeScriptSpecifier(redirect.target.value);
          if (targetPath) candidates.push(targetPath);
        }
      }

      // Inline shell code (`bash -lc "..."`, `sh -ec "..."`) recursively checked for invoked workspace scripts.
      if (runner === "shell") {
        const inline = extractInlineCodeArguments("shell", args);
        if (inline.hasInlineCode) {
          for (const snippet of inline.snippets) {
            const nested = extractCandidateScriptPaths(snippet, depth + 1);
            if (nested.depthExceeded) return { paths: candidates, depthExceeded: true };
            candidates.push(...nested.paths);
          }
          continue;
        }
      }

      // Node/tsx preload modules (`-r`, `--require`, `--import`, `--loader`).
      if (runner === "node") {
        for (let index = 0; index < args.length; index += 1) {
          const arg = args[index]!;
          const value = arg.value;
          if (value === "--") break;
          if (NODE_PRELOAD_VALUE_FLAGS.has(value)) {
            const next = args[index + 1];
            if (next && !wordHasDynamicExpansion(next)) {
              const spec = normalizeScriptSpecifier(next.value);
              if (spec) candidates.push(spec);
            }
            index += 1;
            continue;
          }
          if (value.startsWith("-r") && value.length > 2) {
            const spec = normalizeScriptSpecifier(value.slice(2));
            if (spec) candidates.push(spec);
            continue;
          }
          for (const flag of ["--require=", "--import=", "--loader="]) {
            if (value.startsWith(flag)) {
              const spec = normalizeScriptSpecifier(value.slice(flag.length));
              if (spec) candidates.push(spec);
            }
          }
        }
      }

      if (extractInlineCodeArguments(runner, args).hasInlineCode) {
        continue;
      }

      // First positional script argument for interpreters (bash/python/node/tsx/...).
      let stopFlags = false;
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!;
        const value = arg.value;
        if (!stopFlags && value === "--") {
          stopFlags = true;
          continue;
        }
        if (!stopFlags && value.startsWith("-")) {
          if (value === "-m") break;
          if (FLAGS_WITH_VALUE.has(value)) {
            index += 1;
          }
          continue;
        }
        if (!wordHasDynamicExpansion(arg) && value.trim()) {
          candidates.push(normalizeScriptSpecifier(value));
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
  return { paths: candidates, depthExceeded: false };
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
 * Blocks symlinks escaping `cwd`, binary scripts, depth overflow, and scripts containing obfuscation.
 */
export function extractReferencedWorkspaceScripts(options: {
  command: string;
  cwd: string;
  newlyWrittenPaths?: ReadonlySet<string>;
}): WorkspaceScriptExtractionResult {
  const { command, cwd, newlyWrittenPaths = new Set<string>() } = options;
  const resolvedCwd = resolve(cwd);
  const realCwd = safeRealpath(resolvedCwd) ?? resolvedCwd;
  const extractedCandidates = extractCandidateScriptPaths(command);
  if (extractedCandidates.depthExceeded) {
    return {
      scripts: [],
      blocked: {
        code: "bash-parse-error",
        detail: "Bash nesting exceeded maximum safe inspection depth.",
      },
    };
  }
  const scripts: ExtractedWorkspaceScript[] = [];
  const seenRealPaths = new Set<string>();
  let totalChars = 0;
  let inspectedCount = 0;

  for (const rawPath of extractedCandidates.paths) {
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
