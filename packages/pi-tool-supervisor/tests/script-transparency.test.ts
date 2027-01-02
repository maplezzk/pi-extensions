import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractReferencedWorkspaceScripts,
  inspectBashTransparency,
  inspectScriptBodyTransparency,
  MAX_EXTRACTED_SCRIPT_CHARS,
  MAX_EXTRACTED_SCRIPTS,
} from "../src/script-transparency.ts";

test("inspectBashTransparency 拦截解码执行、eval、内联动态执行与转义/动态命令头", () => {
  const blockedCases: Array<[string, string]> = [
    ["echo aWQ= | base64 -d | bash", "decode-to-exec"],
    ["echo aWQ= | base64 --decode | sh", "decode-to-exec"],
    ["xxd -r -p <<< 6964 | sh", "decode-to-exec"],
    ["openssl enc -d -base64 <<< aWQ= | bash", "decode-to-exec"],
    ['bash -c "$(echo aWQ= | base64 -d)"', "decode-to-exec"],
    ["bash <(echo aWQ= | base64 -d)", "decode-to-exec"],
    ['eval "$cmd"', "shell-eval"],
    ['builtin eval "echo hi"', "shell-eval"],
    ['python3 -c "exec(\'import os\')"', "inline-dynamic-eval"],
    ['python3 -c "import base64; exec(base64.b64decode(\'aW1wb3J0IG9z\'))"', "inline-dynamic-eval"],
    ['node -e "eval(\'1+1\')"', "inline-dynamic-eval"],
    ['node --eval "new Function(\'return 1\')()"', "inline-dynamic-eval"],
    ['bash -lc "eval $x"', "shell-eval"],
    ['sh -ec "echo aWQ= | base64 -d | sh"', "decode-to-exec"],
    ['python3 -uc "exec(\'import os\')"', "inline-dynamic-eval"],
    ['python3 -c"exec(\'import os\')"', "inline-dynamic-eval"],
    ['node -pe "eval(\'1+1\')"', "inline-dynamic-eval"],
    ['node -e"new Function(\'return 1\')()"', "inline-dynamic-eval"],
    ['perl -e "eval 1"', "inline-dynamic-eval"],
    ['ruby -e "eval \'1\'"', "inline-dynamic-eval"],
    ['sudo eval "$cmd"', "shell-eval"],
    ['env -u FOO eval "$cmd"', "shell-eval"],
    ['env -S "python3 -c \'exec(1)\'"', "inline-dynamic-eval"],
    ['timeout 5 eval "$cmd"', "shell-eval"],
    ['nice -n 5 eval "$cmd"', "shell-eval"],
    ['echo "${x:-$(eval "$y")}"', "shell-eval"],
    ['echo $(( $(eval "$y") ))', "shell-eval"],
    ['arr=($(eval "$y"))', "shell-eval"],
    ['[[ $(eval "$y") == ok ]]', "shell-eval"],
    ["$'\\x62\\x61\\x73\\x68' -c id", "escaped-command-head"],
    ["$CMD_HEAD --flag", "dynamic-command-head"],
    ["${RUNNER} script.py", "dynamic-command-head"],
    ['$(echo bash) -c "id"', "dynamic-command-head"],
  ];

  for (const [command, expectedCode] of blockedCases) {
    const result = inspectBashTransparency(command);
    assert.equal(result.transparent, false, `应拦截命令：${command}`);
    assert.equal(result.code, expectedCode, `命令 ${command} 失败码应为 ${expectedCode}`);
  }
});

test("inspectBashTransparency 放行常规明文命令与普通数据处理脚本", () => {
  const allowedCommands = [
    "python3 calc.py --input sales.csv",
    'python3 -c "import json, sys; print(json.dumps({\'ok\': True}))"',
    'node -e "console.log(JSON.stringify({ count: 3 }))"',
    "git status && ls -la",
    `echo '{"a":1}' | jq '.a'`,
    "npm --workspace packages/pi-tool-supervisor test",
  ];

  for (const command of allowedCommands) {
    const result = inspectBashTransparency(command);
    assert.equal(result.transparent, true, `常规明文命令不应被误杀：${command} (${result.detail ?? ""})`);
  }
});

test("inspectScriptBodyTransparency 允许正则 .exec 与普通 base64 编码，拦截动态执行", () => {
  assert.equal(
    inspectScriptBodyTransparency('const match = /foo/.exec("foobar"); console.log(match);', ".js").transparent,
    true,
  );
  assert.equal(
    inspectScriptBodyTransparency('import base64\nprint(base64.b64encode(b"hello"))\n', ".py").transparent,
    true,
  );
  assert.equal(
    inspectScriptBodyTransparency('import base64\nexec(base64.b64decode("aW1wb3J0IG9z"))\n', ".py").transparent,
    false,
  );
  assert.equal(
    inspectScriptBodyTransparency('const fn = new Function("return 42"); fn();', ".ts").transparent,
    false,
  );
});

test("extractReferencedWorkspaceScripts 提取工作区内明文脚本并标注当轮新写", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-scripts-"));
  try {
    const calcScript = join(workspace, "calc.py");
    const helperScript = join(workspace, "helper.sh");
    await writeFile(calcScript, "print('summary')\n", "utf8");
    await writeFile(helperScript, "#!/usr/bin/env bash\necho ok\n", "utf8");

    const extracted = extractReferencedWorkspaceScripts({
      command: "python3 -u ./calc.py --csv data.csv && ./helper.sh",
      cwd: workspace,
      newlyWrittenPaths: new Set([calcScript]),
    });

    assert.equal(extracted.blocked, undefined);
    assert.equal(extracted.scripts.length, 2);
    assert.equal(extracted.scripts[0]?.relativePath, "calc.py");
    assert.equal(extracted.scripts[0]?.newlyWrittenInTurn, true);
    assert.match(extracted.scripts[0]?.content ?? "", /print\('summary'\)/);
    assert.equal(extracted.scripts[1]?.relativePath, "helper.sh");
    assert.equal(extracted.scripts[1]?.newlyWrittenInTurn, false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extractReferencedWorkspaceScripts 拦截工作区内混淆脚本、二进制脚本与越界软链接", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-scripts-block-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-supervisor-outside-"));
  try {
    const obfuscatedPy = join(workspace, "obf.py");
    await writeFile(obfuscatedPy, 'import base64\nexec(base64.b64decode("cHJpbnQoMSk="))\n', "utf8");
    const obfResult = extractReferencedWorkspaceScripts({
      command: "python3 obf.py",
      cwd: workspace,
    });
    assert.ok(obfResult.blocked);
    assert.equal(obfResult.blocked?.code, "inline-dynamic-eval");

    const obfuscatedSh = join(workspace, "obf.sh");
    await writeFile(obfuscatedSh, '#!/usr/bin/env bash\neval "$PAYLOAD"\n', "utf8");
    const shResult = extractReferencedWorkspaceScripts({
      command: "bash ./obf.sh",
      cwd: workspace,
    });
    assert.ok(shResult.blocked);
    assert.equal(shResult.blocked?.code, "shell-eval");

    const outsideSecret = join(outside, "escape.py");
    await writeFile(outsideSecret, "print('outside')\n", "utf8");
    const symlinkPath = join(workspace, "escape-link.py");
    await symlink(outsideSecret, symlinkPath);
    const escapeResult = extractReferencedWorkspaceScripts({
      command: "python3 ./escape-link.py",
      cwd: workspace,
    });
    assert.ok(escapeResult.blocked);
    assert.equal(escapeResult.blocked?.code, "workspace-symlink-escape");

    const binaryScript = join(workspace, "bin.py");
    await writeFile(binaryScript, Buffer.from([0x70, 0x72, 0x00, 0x69]));
    const binaryResult = extractReferencedWorkspaceScripts({
      command: "python3 bin.py",
      cwd: workspace,
    });
    assert.ok(binaryResult.blocked);
    assert.equal(binaryResult.blocked?.code, "binary-script");

    // 绝对路径指向工作区外系统脚本不按工作区软链逃逸误判。
    const externalAbs = extractReferencedWorkspaceScripts({
      command: `python3 ${outsideSecret}`,
      cwd: workspace,
    });
    assert.equal(externalAbs.blocked, undefined);
    assert.equal(externalAbs.scripts.length, 0);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("inspectBashTransparency 与 extractReferencedWorkspaceScripts 对超递归深度保持 fail-closed", async () => {
  const deepEval = 'bash -c \'bash -c "bash -c \\"bash -c \\\\\\"bash -c \\\\\\\\\\\\\\"echo ok\\\\\\\\\\\\\\"\\\\\\"\\""\'';
  const deepSubst = "echo $(echo $(echo $(echo $(echo $(echo ok)))))";
  assert.equal(inspectBashTransparency(deepSubst).transparent, false);
  assert.equal(inspectBashTransparency(deepSubst).code, "bash-parse-error");
  assert.equal(inspectBashTransparency(deepEval).transparent, false);

  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-scripts-depth-"));
  try {
    const deepExtract = extractReferencedWorkspaceScripts({ command: deepEval, cwd: workspace });
    assert.ok(deepExtract.blocked);
    assert.equal(deepExtract.blocked?.code, "bash-parse-error");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extractReferencedWorkspaceScripts 覆盖输入重定向脚本与 Node 预加载模块", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-scripts-preload-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-supervisor-scripts-preload-out-"));
  try {
    const redirPy = join(workspace, "redir.py");
    await writeFile(redirPy, "print('from stdin')\n", "utf8");
    const redirExtracted = extractReferencedWorkspaceScripts({
      command: "python3 < ./redir.py",
      cwd: workspace,
      newlyWrittenPaths: new Set([redirPy]),
    });
    assert.equal(redirExtracted.blocked, undefined);
    assert.equal(redirExtracted.scripts[0]?.relativePath, "redir.py");
    assert.equal(redirExtracted.scripts[0]?.newlyWrittenInTurn, true);

    const obfRedir = join(workspace, "obf-stdin.sh");
    await writeFile(obfRedir, 'eval "$SECRET"\n', "utf8");
    const obfRedirRes = extractReferencedWorkspaceScripts({
      command: "bash < ./obf-stdin.sh",
      cwd: workspace,
    });
    assert.equal(obfRedirRes.blocked?.code, "shell-eval");

    const preloadObf = join(workspace, "preload.mjs");
    const appJs = join(workspace, "app.mjs");
    await writeFile(preloadObf, 'eval("1+1");\n', "utf8");
    await writeFile(appJs, "console.log('ok');\n", "utf8");
    for (const cmd of [
      "node -r ./preload.mjs ./app.mjs",
      "node --require=./preload.mjs ./app.mjs",
      "node --import ./preload.mjs ./app.mjs",
      "node --loader=./preload.mjs ./app.mjs",
    ]) {
      const res = extractReferencedWorkspaceScripts({ command: cmd, cwd: workspace });
      assert.equal(res.blocked?.code, "inline-dynamic-eval", `应拦截预加载命令：${cmd}`);
    }

    const outsideLoader = join(outside, "ext-loader.mjs");
    await writeFile(outsideLoader, "export {};\n", "utf8");
    await symlink(outsideLoader, join(workspace, "link-loader.mjs"));
    const linkLoaderRes = extractReferencedWorkspaceScripts({
      command: "node --import ./link-loader.mjs ./app.mjs",
      cwd: workspace,
    });
    assert.equal(linkLoaderRes.blocked?.code, "workspace-symlink-escape");
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("extractReferencedWorkspaceScripts 独立验证 MAX_EXTRACTED_SCRIPTS 数量上限与总字符截断上限", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-supervisor-scripts-cap-"));
  try {
    // 1. 6 个极短脚本（总字符远小于 20,000），精准验证 MAX_EXTRACTED_SCRIPTS 数量上限。
    const shortNames: string[] = [];
    for (let index = 0; index < MAX_EXTRACTED_SCRIPTS + 2; index += 1) {
      const name = `short_${index}.py`;
      shortNames.push(name);
      await writeFile(join(workspace, name), `print(${index})\n`, "utf8");
    }
    const shortExtracted = extractReferencedWorkspaceScripts({
      command: shortNames.map((name) => `python3 ${name}`).join(" && "),
      cwd: workspace,
    });
    assert.equal(shortExtracted.blocked, undefined);
    assert.equal(shortExtracted.scripts.length, MAX_EXTRACTED_SCRIPTS);
    assert.ok(shortExtracted.scripts.every((script) => !script.truncated));

    // 2. 少量长脚本验证 MAX_EXTRACTED_SCRIPT_CHARS 总字符截断上限。
    const longNames: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const name = `long_${index}.py`;
      longNames.push(name);
      await writeFile(join(workspace, name), `# ${"a".repeat(9_000)}\n`, "utf8");
    }
    const longExtracted = extractReferencedWorkspaceScripts({
      command: longNames.map((name) => `python3 ${name}`).join(" && "),
      cwd: workspace,
    });
    assert.equal(longExtracted.blocked, undefined);
    const totalChars = longExtracted.scripts.reduce((sum, script) => sum + script.content.length, 0);
    assert.ok(totalChars <= MAX_EXTRACTED_SCRIPT_CHARS);
    assert.ok(longExtracted.scripts.some((script) => script.truncated));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
