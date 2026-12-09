// Python script execution context and exit-code propagation contract.
// Uses the public runtime entry with a deterministic injected Python run seam;
// the worker-source assertions pin the corresponding Pyodide setup.

global.window = { location: { protocol: 'https:' } };
global.document = { getElementById: () => null };

const assert = require('assert');
const M = require('./helpers/core.cjs');
const { PY_WORKER_SOURCE } = require('./helpers/runtime.cjs');
const { createRuntime } = require('../src/index.js');

async function main() {
  const workspace = new M.MemoryWorkspace({ dirs: ['sub'] });
  await workspace.write('sub/print_file.py', 'print(__file__)\n');
  await workspace.write('sub/async_script.py', 'import asyncio\nawait asyncio.sleep(0)\nprint("async-ok")\n');
  await workspace.write('sub/exit_two.py', 'import sys\nsys.exit(2)\n');
  await workspace.write('sub/exit_huge.py', 'import sys\nsys.exit(9007199254740993)\n');
  await workspace.write('sub/name_error.py', 'print(missing_name)\n');

  const session = (await createRuntime({
    workerAssets: { pyWorkerSource: '/* unused by this unit */', grepWorkerSource: '/* unused by this unit */' },
  })).createSession();
  const pythonRuntime = session.pythonRuntime();
  const calls = [];
  pythonRuntime.run = async (code, vfs, opts) => {
    calls.push({ code, scriptFile: opts.scriptFile, scriptArgs: opts.scriptArgs });
    const base = {
      stderr: '', error: null, exitCode: 0,
      inputBytes: 0, outputBytes: 0,
      written: [], mkdirs: [], deleted: [],
      conflicts: [], writeFailed: [], notPersisted: [],
    };
    if (code.includes('sys.exit(2)')) return Object.assign({}, base, { exitCode: 2 });
    if (code.includes('sys.exit(9007199254740993)')) {
      return Object.assign({}, base, {
        stderr: 'python: SystemExit status 9007199254740993 exceeds the JavaScript safe integer range; mapped to 1',
        exitCode: 1,
      });
    }
    if (code.includes('await asyncio.sleep(0)')) {
      return Object.assign({}, base, { stdout: 'async-ok' });
    }
    if (code.includes('missing_name')) {
      return Object.assign({}, base, {
        error: 'Traceback (most recent call last):\nNameError: name \'missing_name\' is not defined',
        exitCode: 1,
      });
    }
    // The real worker prints the injected file name for print(__file__).
    return Object.assign({}, base, { stdout: opts.scriptFile });
  };

  const fileRun = await session.execute({
    kind: 'shell',
    input: "cd sub && python print_file.py alpha 'two words'",
    context: { filesystem: workspace },
  });
  assert.strictEqual(fileRun.ok, true);
  assert.strictEqual(fileRun.output, '/mnt/workspace/sub/print_file.py');
  assert.strictEqual(fileRun.exitCode, 0);
  assert.deepStrictEqual(calls[0], {
    code: 'print(__file__)\n',
    scriptFile: '/mnt/workspace/sub/print_file.py',
    scriptArgs: ['alpha', 'two words'],
  });

  const asyncRun = await session.execute({
    kind: 'shell', input: 'cd sub && python async_script.py', context: { filesystem: workspace },
  });
  assert.strictEqual(asyncRun.ok, true);
  assert.strictEqual(asyncRun.output, 'async-ok');

  const hugeExitRun = await session.execute({
    kind: 'shell', input: 'cd sub && python exit_huge.py', context: { filesystem: workspace },
  });
  assert.strictEqual(hugeExitRun.ok, false);
  assert.strictEqual(hugeExitRun.exitCode, 1);
  assert.match(hugeExitRun.output, /9007199254740993.*mapped to 1/);

  const exitRun = await session.execute({
    kind: 'shell', input: 'cd sub && python exit_two.py', context: { filesystem: workspace },
  });
  assert.strictEqual(exitRun.ok, false);
  assert.strictEqual(exitRun.isError, true);
  assert.strictEqual(exitRun.exitCode, 2);

  const nameErrorRun = await session.execute({
    kind: 'shell', input: 'cd sub && python name_error.py', context: { filesystem: workspace },
  });
  assert.strictEqual(nameErrorRun.ok, false);
  assert.strictEqual(nameErrorRun.exitCode, 1);
  assert.match(nameErrorRun.output, /NameError/);

  assert(PY_WORKER_SOURCE.includes("globals()['__file__'] = __locus_file"));
  assert(PY_WORKER_SOURCE.includes('__locus_sys.argv = __locus_argv'));
  assert(PY_WORKER_SOURCE.includes('PyCF_ALLOW_TOP_LEVEL_AWAIT'));
  assert(PY_WORKER_SOURCE.includes('await __locus_result'));
  assert(PY_WORKER_SOURCE.includes('Number.isSafeInteger(number)'));
  assert(PY_WORKER_SOURCE.includes('bits = value.bit_length()'));
  assert(PY_WORKER_SOURCE.includes('exceeds the JavaScript safe integer range; mapped to 1'));
  assert(PY_WORKER_SOURCE.includes('isinstance(exc, SystemExit)'));
  assert(PY_WORKER_SOURCE.includes('isinstance(code, int)'));
  assert(PY_WORKER_SOURCE.includes('exitCode: exitCode'));

  console.log('PASS python script context includes absolute __file__ and argv');
  console.log('PASS top-level await runs in Python script files');
  console.log('PASS Python SystemExit(2) exit code reaches the public bash result');
  console.log('PASS oversized Python exit status stays failed with its exact value diagnosed');
  console.log('PASS Python NameError reaches the public bash result as exit code 1');
  console.log('PASS worker source injects script context and preserves exact status through JS');
  console.log('6/6 Python script ergonomics checks passed');
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
