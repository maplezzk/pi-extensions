import {
  type ArithmeticExpression,
  type Command,
  type Node,
  type ParsedScript,
  type Redirect,
  type TestExpression,
  type Word,
  type WordPart,
} from "unbash";

export const MAX_BASH_RECURSION_DEPTH = 4;

const COMMAND_WRAPPERS = new Set([
  "env",
  "sudo",
  "nohup",
  "time",
  "nice",
  "timeout",
  "command",
  "builtin",
  "exec",
]);

const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
const SUDO_VALUE_FLAGS = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U", "--user", "--group", "--chdir"]);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const NICE_VALUE_FLAGS = new Set(["-n", "--adjustment"]);
const EXEC_VALUE_FLAGS = new Set(["-a"]);

const SHELL_EXECUTORS = new Set(["sh", "bash", "zsh", "dash", "ksh", "source", "."]);
const PYTHON_EXECUTORS = /^python(?:\d+(?:\.\d+)*)?$/i;
const NODE_EXECUTORS = new Set(["node", "nodejs", "tsx", "ts-node", "deno", "bun"]);
const PERL_EXECUTORS = new Set(["perl"]);
const RUBY_EXECUTORS = new Set(["ruby"]);

export type BashRunnerKind = "shell" | "python" | "node" | "perl" | "ruby" | "other";

export interface UnwrappedBashCommand {
  head?: Word;
  args: Word[];
  envSplitStrings: string[];
}

export interface InlineCodeExtraction {
  snippets: string[];
  hasInlineCode: boolean;
}

export function commandBaseName(raw: string): string {
  const normalized = raw.replaceAll("\\", "/");
  const slashIndex = normalized.lastIndexOf("/");
  return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

export function classifyBashRunner(commandName: string): BashRunnerKind {
  const base = commandBaseName(commandName);
  if (SHELL_EXECUTORS.has(base)) return "shell";
  if (PYTHON_EXECUTORS.test(base)) return "python";
  if (NODE_EXECUTORS.has(base)) return "node";
  if (PERL_EXECUTORS.has(base)) return "perl";
  if (RUBY_EXECUTORS.has(base)) return "ruby";
  return "other";
}

export function wordHasDynamicExpansion(word: Word | undefined): boolean {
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
      if ((part.type === "BraceExpansion" || part.type === "ExtendedGlob") && part.parts && check(part.parts)) {
        return true;
      }
    }
    return false;
  };
  return check(word.parts);
}

export function collectNestedScriptsFromArithmetic(
  expr: ArithmeticExpression | undefined,
  out: ParsedScript[],
): void {
  if (!expr) return;
  switch (expr.type) {
    case "ArithmeticBinary":
      collectNestedScriptsFromArithmetic(expr.left, out);
      collectNestedScriptsFromArithmetic(expr.right, out);
      return;
    case "ArithmeticUnary":
      collectNestedScriptsFromArithmetic(expr.operand, out);
      return;
    case "ArithmeticTernary":
      collectNestedScriptsFromArithmetic(expr.test, out);
      collectNestedScriptsFromArithmetic(expr.consequent, out);
      collectNestedScriptsFromArithmetic(expr.alternate, out);
      return;
    case "ArithmeticGroup":
      collectNestedScriptsFromArithmetic(expr.expression, out);
      return;
    case "ArithmeticWord":
      collectNestedScriptsFromParts(expr.parts, out);
      return;
    case "ArithmeticCommandExpansion":
      if (expr.script) out.push(expr.script);
      return;
  }
}

function collectNestedScriptsFromParts(
  parts: readonly WordPart[] | undefined,
  out: ParsedScript[],
): void {
  if (!parts) return;
  for (const part of parts) {
    switch (part.type) {
      case "CommandExpansion":
      case "ProcessSubstitution":
        if (part.script) out.push(part.script);
        break;
      case "DoubleQuoted":
      case "LocaleString":
        collectNestedScriptsFromParts(part.parts, out);
        break;
      case "ParameterExpansion":
        collectNestedScriptsFromParts(part.indexParts, out);
        collectNestedScriptsFromWord(part.operand, out);
        collectNestedScriptsFromWord(part.slice?.offset, out);
        collectNestedScriptsFromWord(part.slice?.length, out);
        collectNestedScriptsFromWord(part.replace?.pattern, out);
        collectNestedScriptsFromWord(part.replace?.replacement, out);
        break;
      case "ArithmeticExpansion":
        collectNestedScriptsFromArithmetic(part.expression, out);
        break;
      case "BraceExpansion":
      case "ExtendedGlob":
        collectNestedScriptsFromParts(part.parts, out);
        break;
      default:
        break;
    }
  }
}

/** Collects every embedded ParsedScript from a Word, including ParameterExpansion & ArithmeticExpansion. */
export function collectNestedScriptsFromWord(
  word: Word | undefined,
  out: ParsedScript[],
): void {
  if (!word?.parts) return;
  collectNestedScriptsFromParts(word.parts, out);
}

/** Collects every embedded ParsedScript from a list of Redirects. */
export function collectNestedScriptsFromRedirects(
  redirects: readonly Redirect[],
  out: ParsedScript[],
): void {
  for (const redirect of redirects) {
    collectNestedScriptsFromWord(redirect.target, out);
    collectNestedScriptsFromWord(redirect.body, out);
  }
}

/** Collects every embedded ParsedScript from a TestExpression (`[[ ... ]]`). */
export function collectNestedScriptsFromTestExpression(
  expr: TestExpression | undefined,
  out: ParsedScript[],
): void {
  if (!expr) return;
  switch (expr.type) {
    case "TestUnary":
      collectNestedScriptsFromWord(expr.operand, out);
      return;
    case "TestBinary":
      collectNestedScriptsFromWord(expr.left, out);
      collectNestedScriptsFromWord(expr.right, out);
      return;
    case "TestLogical":
      collectNestedScriptsFromTestExpression(expr.left, out);
      collectNestedScriptsFromTestExpression(expr.right, out);
      return;
    case "TestNot":
      collectNestedScriptsFromTestExpression(expr.operand, out);
      return;
    case "TestGroup":
      collectNestedScriptsFromTestExpression(expr.expression, out);
      return;
  }
}

/** Collects every embedded ParsedScript attached to a Command (prefixes, arrays, name, args, redirects). */
export function collectNestedScriptsFromCommand(
  command: Command,
  out: ParsedScript[],
): void {
  for (const prefix of command.prefix) {
    collectNestedScriptsFromWord(prefix.value, out);
    collectNestedScriptsFromParts(prefix.indexParts, out);
    if (prefix.array) {
      for (const element of prefix.array) collectNestedScriptsFromWord(element, out);
    }
  }
  collectNestedScriptsFromWord(command.name, out);
  for (const arg of command.suffix) collectNestedScriptsFromWord(arg, out);
  collectNestedScriptsFromRedirects(command.redirects, out);
}

/** Collects all Command nodes and Redirect nodes recursively across a ParsedScript / AST Node. */
export function collectCommandsAndRedirects(
  node: Node | ParsedScript,
  outCommands: Command[],
  outRedirects: Redirect[],
): void {
  const visitNested = (scripts: ParsedScript[]) => {
    for (const script of scripts) {
      collectCommandsAndRedirects(script, outCommands, outRedirects);
    }
  };
  switch (node.type) {
    case "Script":
      for (const stmt of node.commands) collectCommandsAndRedirects(stmt, outCommands, outRedirects);
      return;
    case "Statement": {
      outRedirects.push(...node.redirects);
      const nested: ParsedScript[] = [];
      collectNestedScriptsFromRedirects(node.redirects, nested);
      collectCommandsAndRedirects(node.command, outCommands, outRedirects);
      visitNested(nested);
      return;
    }
    case "Command": {
      outCommands.push(node);
      outRedirects.push(...node.redirects);
      const nested: ParsedScript[] = [];
      collectNestedScriptsFromCommand(node, nested);
      visitNested(nested);
      return;
    }
    case "Pipeline":
    case "AndOr":
      for (const child of node.commands) collectCommandsAndRedirects(child, outCommands, outRedirects);
      return;
    case "If":
      collectCommandsAndRedirects(node.clause, outCommands, outRedirects);
      collectCommandsAndRedirects(node.then, outCommands, outRedirects);
      if (node.else) collectCommandsAndRedirects(node.else, outCommands, outRedirects);
      return;
    case "For":
    case "Select": {
      const nested: ParsedScript[] = [];
      for (const word of node.wordlist) collectNestedScriptsFromWord(word, nested);
      visitNested(nested);
      collectCommandsAndRedirects(node.body, outCommands, outRedirects);
      return;
    }
    case "ArithmeticFor": {
      const nested: ParsedScript[] = [];
      collectNestedScriptsFromArithmetic(node.initialize, nested);
      collectNestedScriptsFromArithmetic(node.test, nested);
      collectNestedScriptsFromArithmetic(node.update, nested);
      visitNested(nested);
      collectCommandsAndRedirects(node.body, outCommands, outRedirects);
      return;
    }
    case "While":
      collectCommandsAndRedirects(node.clause, outCommands, outRedirects);
      collectCommandsAndRedirects(node.body, outCommands, outRedirects);
      return;
    case "Subshell":
    case "BraceGroup":
      collectCommandsAndRedirects(node.body, outCommands, outRedirects);
      return;
    case "CompoundList":
      for (const stmt of node.commands) collectCommandsAndRedirects(stmt, outCommands, outRedirects);
      return;
    case "Function":
    case "Coproc": {
      outRedirects.push(...node.redirects);
      const nested: ParsedScript[] = [];
      collectNestedScriptsFromRedirects(node.redirects, nested);
      collectCommandsAndRedirects(node.body, outCommands, outRedirects);
      visitNested(nested);
      return;
    }
    case "Case": {
      const nested: ParsedScript[] = [];
      collectNestedScriptsFromWord(node.word, nested);
      for (const item of node.items) {
        for (const pat of item.pattern) collectNestedScriptsFromWord(pat, nested);
        collectCommandsAndRedirects(item.body, outCommands, outRedirects);
      }
      visitNested(nested);
      return;
    }
    case "TestCommand": {
      const nested: ParsedScript[] = [];
      collectNestedScriptsFromTestExpression(node.expression, nested);
      visitNested(nested);
      return;
    }
    case "ArithmeticCommand": {
      const nested: ParsedScript[] = [];
      collectNestedScriptsFromArithmetic(node.expression, nested);
      visitNested(nested);
      return;
    }
  }
}

/**
 * Unwraps transparent command wrappers (`env`, `sudo`, `nohup`, `time`, `nice`, `timeout`,
 * `command`, `builtin`, `exec`) while stopping if a token has an opaque/dynamic head.
 */
export function unwrapBashCommand(
  command: Command,
  hasOpaqueHead?: (word: Word) => boolean,
): UnwrappedBashCommand {
  if (!command.name) return { head: undefined, args: [], envSplitStrings: [] };
  const words: Word[] = [command.name, ...command.suffix];
  const envSplitStrings: string[] = [];
  let index = 0;

  while (index < words.length) {
    const current = words[index]!;
    if (hasOpaqueHead?.(current)) {
      return { head: current, args: words.slice(index + 1), envSplitStrings };
    }
    const base = commandBaseName(current.value);
    if (!COMMAND_WRAPPERS.has(base)) {
      return { head: current, args: words.slice(index + 1), envSplitStrings };
    }
    index += 1;
    let consumedTimeoutDuration = false;

    while (index < words.length) {
      const next = words[index]!;
      const value = next.value;
      if (value === "--") {
        index += 1;
        break;
      }
      if (base === "env") {
        if (value.startsWith("--split-string=")) {
          envSplitStrings.push(value.slice("--split-string=".length));
          index += 1;
          continue;
        }
        if (value.startsWith("-S") && value.length > 2) {
          envSplitStrings.push(value.slice(2));
          index += 1;
          continue;
        }
        if (value === "-S" || value === "--split-string") {
          const splitArg = words[index + 1];
          if (splitArg) envSplitStrings.push(splitArg.value);
          index += 2;
          continue;
        }
        if (ENV_VALUE_FLAGS.has(value)) {
          index += 2;
          continue;
        }
        if (value.startsWith("-")) {
          index += 1;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
          index += 1;
          continue;
        }
        break;
      }
      if (base === "sudo") {
        if (SUDO_VALUE_FLAGS.has(value)) {
          index += 2;
          continue;
        }
        if (value.startsWith("-")) {
          index += 1;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
          index += 1;
          continue;
        }
        break;
      }
      if (base === "timeout") {
        if (TIMEOUT_VALUE_FLAGS.has(value)) {
          index += 2;
          continue;
        }
        if (value.startsWith("-")) {
          index += 1;
          continue;
        }
        if (!consumedTimeoutDuration) {
          consumedTimeoutDuration = true;
          index += 1;
          continue;
        }
        break;
      }
      if (base === "nice") {
        if (NICE_VALUE_FLAGS.has(value)) {
          index += 2;
          continue;
        }
        if (value.startsWith("-")) {
          index += 1;
          continue;
        }
        break;
      }
      if (base === "exec") {
        if (EXEC_VALUE_FLAGS.has(value)) {
          index += 2;
          continue;
        }
        if (value.startsWith("-")) {
          index += 1;
          continue;
        }
        break;
      }
      if (value.startsWith("-")) {
        index += 1;
        continue;
      }
      break;
    }
  }

  return { head: undefined, args: [], envSplitStrings };
}

/**
 * Extracts inline code snippets from shell (`bash -lc`), Python (`python3 -uc`, `python3 -c"..."`),
 * Node (`node -pe`, `node -e"..."`), Perl (`perl -e`), and Ruby (`ruby -e`) commands.
 */
export function extractInlineCodeArguments(
  runner: BashRunnerKind,
  args: readonly Word[],
): InlineCodeExtraction {
  const snippets: string[] = [];
  let hasInlineCode = false;

  if (runner === "shell") {
    let sawC = false;
    let stopFlags = false;
    for (let index = 0; index < args.length; index += 1) {
      const value = args[index]!.value;
      if (!stopFlags && value === "--") {
        stopFlags = true;
        continue;
      }
      if (!stopFlags && value.startsWith("-") && value.length > 1) {
        if (value === "-o" || value === "+o") {
          index += 1;
          continue;
        }
        if (/^-[a-zA-Z]+$/.test(value) && value.includes("c")) {
          sawC = true;
          continue;
        }
        if (value.startsWith("-c") && value.length > 2) {
          // Attached `-c<snippet>` when not purely short-flag letters.
          snippets.push(value.slice(2));
          hasInlineCode = true;
          break;
        }
        continue;
      }
      if (sawC) {
        snippets.push(value);
        hasInlineCode = true;
      }
      break;
    }
    return { snippets, hasInlineCode };
  }

  if (runner === "python") {
    for (let index = 0; index < args.length; index += 1) {
      const value = args[index]!.value;
      if (value === "--" || !value.startsWith("-") || value === "-") break;
      if (value === "-m" || value === "-W" || value === "-X") {
        index += 1;
        continue;
      }
      if (value === "-c") {
        const next = args[index + 1];
        if (next) snippets.push(next.value);
        hasInlineCode = true;
        break;
      }
      // Bundled or attached python short flags: `-uc "code"`, `-c"code"`, `-uc"code"`.
      const bundledMatch = value.match(/^-[a-zA-Z]*?c(.*)$/);
      if (bundledMatch) {
        const attached = bundledMatch[1] ?? "";
        if (attached.length > 0) {
          snippets.push(attached);
        } else {
          const next = args[index + 1];
          if (next) snippets.push(next.value);
        }
        hasInlineCode = true;
        break;
      }
    }
    return { snippets, hasInlineCode };
  }

  if (runner === "node") {
    for (let index = 0; index < args.length; index += 1) {
      const value = args[index]!.value;
      if (value === "--") break;
      if (!value.startsWith("-")) break;
      if (value === "-e" || value === "--eval" || value === "-p" || value === "--print" || value === "-pe" || value === "-ep") {
        const next = args[index + 1];
        if (next) {
          snippets.push(next.value);
          index += 1;
        }
        hasInlineCode = true;
        continue;
      }
      if (value.startsWith("--eval=")) {
        snippets.push(value.slice("--eval=".length));
        hasInlineCode = true;
        continue;
      }
      if (value.startsWith("--print=")) {
        snippets.push(value.slice("--print=".length));
        hasInlineCode = true;
        continue;
      }
      const nodeAttached = value.match(/^-(?:pe|ep|e|p)(.+)$/);
      if (nodeAttached) {
        snippets.push(nodeAttached[1]!);
        hasInlineCode = true;
        continue;
      }
      if (value === "-r" || value === "--require" || value === "--import" || value === "--loader" || value === "--conditions") {
        index += 1;
        continue;
      }
    }
    return { snippets, hasInlineCode };
  }

  if (runner === "perl" || runner === "ruby") {
    for (let index = 0; index < args.length; index += 1) {
      const value = args[index]!.value;
      if (value === "--" || !value.startsWith("-")) break;
      if (value === "-e" || (runner === "perl" && value === "-E")) {
        const next = args[index + 1];
        if (next) {
          snippets.push(next.value);
          index += 1;
        }
        hasInlineCode = true;
        continue;
      }
      const match = runner === "perl"
        ? value.match(/^-[a-zA-Z]*?[eE](.*)$/)
        : value.match(/^-[a-zA-Z]*?e(.*)$/);
      if (match && !value.startsWith("--") && !value.startsWith("-r")) {
        const attached = match[1] ?? "";
        if (attached.length > 0) {
          snippets.push(attached);
        } else {
          const next = args[index + 1];
          if (next) {
            snippets.push(next.value);
            index += 1;
          }
        }
        hasInlineCode = true;
      }
    }
    return { snippets, hasInlineCode };
  }

  return { snippets, hasInlineCode };
}
