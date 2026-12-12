import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { predictTrajectory } from './trajectory.mjs';

const wasmUrl = new URL('../../../native/external/emscripten/box2d-v3/box2d-v3.wasm', import.meta.url);
const wasm = await readFile(wasmUrl);

const snapshot = {
    gravity: { x: 0, y: -320 },
    body: { x: 0, y: 120, vx: 96, vy: 0, radius: 8, restitution: 0 },
    boxes: [{ x: 200, y: 0, width: 400, height: 20, restitution: 0 }],
    steps: 121,
    sampleEvery: 4,
};

test('predicts a falling circle, including the first contact and the final sample', async () => {
    const { points, firstContactStep } = await predictTrajectory(snapshot, wasm);
    assert.equal(points.length, 2 * (Math.ceil(snapshot.steps / snapshot.sampleEvery) + 1));
    assert.deepEqual([...points.slice(0, 2)], [0, 120]);
    assert.ok(points[2] > 0);
    assert.ok(points[3] < 120);
    assert.ok(firstContactStep > 40 && firstContactStep < 61);
    assert.ok(Math.abs(points.at(-1) - 18) < 1);
});

test('repeating snapshots is deterministic and a different world has no previous contacts', async () => {
    const noFloor = { ...snapshot, boxes: [] };
    const first = await predictTrajectory(snapshot, wasm);
    const empty = await predictTrajectory(noFloor, wasm);
    const repeated = await predictTrajectory({ ...snapshot, repetitions: 3 }, wasm);
    assert.equal(empty.firstContactStep, null);
    assert.ok(empty.points.at(-1) < 0);
    assert.deepEqual(first.points, repeated.points);
    assert.equal(first.firstContactStep, repeated.firstContactStep);
});

test('rejects invalid snapshots and unbounded step requests', async () => {
    await assert.rejects(() => predictTrajectory({ ...snapshot, steps: 10000 }, wasm), /steps/);
    await assert.rejects(() => predictTrajectory({ ...snapshot, body: { ...snapshot.body, radius: 0 } }, wasm), /positive/);
    await assert.rejects(() => predictTrajectory({ ...snapshot, gravity: { x: 0, y: NaN } }, wasm), /finite/);
});

test('the worker script returns the same Box2D samples and reports invalid requests', async () => {
    const workerUrl = new URL('./trajectory-worker.mjs', import.meta.url).href;
    const bootstrap = `
        const { parentPort, workerData } = require('node:worker_threads');
        // Node lacks the browser Worker global and file:// fetch. Bridge transport only.
        globalThis.self = { postMessage: (data, transfer) => parentPort.postMessage(data, transfer) };
        globalThis.fetch = async (url) => {
            if (url.protocol !== 'file:' || !url.pathname.endsWith('/trajectory.wasm')) throw new Error('Unexpected WASM URL');
            return new Response(workerData.wasm);
        };
        import(workerData.workerUrl).then(() => {
            parentPort.on('message', data => self.onmessage({ data }));
        });
    `;
    const worker = new Worker(bootstrap, { eval: true, workerData: { workerUrl, wasm } });
    try {
        const firstReply = once(worker, 'message');
        worker.postMessage({ id: 1, args: [snapshot] });
        const [result] = await firstReply;
        const expected = await predictTrajectory(snapshot, wasm);
        assert.equal(result.id, 1);
        assert.equal(result.ok, true);
        assert.deepEqual(result.value.points, expected.points);
        assert.equal(result.value.firstContactStep, expected.firstContactStep);

        const secondReply = once(worker, 'message');
        worker.postMessage({ id: 2, args: [{ ...snapshot, steps: 0 }] });
        const [invalid] = await secondReply;
        assert.equal(invalid.id, 2);
        assert.equal(invalid.ok, false);
        assert.match(invalid.error, /steps/);
    } finally {
        await worker.terminate();
    }
});
