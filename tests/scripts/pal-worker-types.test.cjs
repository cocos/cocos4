// The engine declares the `pal/worker` contract itself (@types/pal/worker.d.ts) so that type checks
// work with any installed PAL. When a real PAL worker module is present, prove that its public
// types are structurally identical to that declaration, so the two cannot drift apart silently.
// PAL_WORKER_TYPES=<path to worker/type.d.ts> checks a local cocos-pal build instead.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const engine = path.resolve(__dirname, '../..');
const realTypes = process.env.PAL_WORKER_TYPES
    ? path.resolve(process.env.PAL_WORKER_TYPES)
    : path.join(engine, 'pal/worker/type.d.ts');

test('the standalone PAL worker interfaces support module augmentation and match the native engine types', (t) => {
    checkContract(t, path.join(engine, 'cocos/misc/worker-types.ts'));
});

test('@types/pal/worker.d.ts matches the PAL worker contract', { skip: !fs.existsSync(realTypes) && 'no real PAL worker module installed' }, (t) => {
    checkContract(t, realTypes);
});

function checkContract(t, types) {
    const ts = require(path.join(engine, 'node_modules/typescript'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pal worker types '));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const names = ['IWorker', 'IWorkerDiagnosis', 'IWorkerBackend', 'IPlatformWorkerBackend', 'IWorkerResolution', 'IWorkerCapabilities'];
    // Check an isolated copy so a type dependency on engine sources cannot go unnoticed.
    const contract = path.join(dir, 'worker.d.ts');
    fs.copyFileSync(path.join(engine, '@types/pal/worker.d.ts'), contract);
    fs.copyFileSync(types, path.join(dir, 'real.d.ts'));
    const check = path.join(dir, 'check.ts');
    fs.writeFileSync(check, [
        "import * as Engine from 'pal/worker';",
        "import type * as Pal from './real';",
        "declare module 'pal/worker' { interface IWorker { readonly diagnosticTag?: string; } }",
        "const worker = Engine.createWorkerBackend().createScriptWorker('worker.js');",
        'const tag: string | undefined = worker.diagnosticTag;',
        'type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;',
        ...names.map((n) => `export const ${n}: Same<Engine.${n}, Pal.${n}> = true;`),
    ].join('\n'));
    const program = ts.createProgram([contract, check], {
        strict: true, noEmit: true, types: [], lib: ['lib.es2017.d.ts', 'lib.dom.d.ts'],
    });
    const diagnostics = ts.getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    assert.deepEqual(diagnostics, []);
}
