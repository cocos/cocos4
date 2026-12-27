// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./vendor/wasm.d.ts" />
import { ensureWasmModuleReady, instantiateWasm } from 'pal/wasm';
import { loadBinary } from './vendor/binary';
import { getError, warnID } from '../../core';
import { WasmBox2D3, Box2DExports } from './box2d-wasm';

let ready: Promise<WasmBox2D3> | undefined;
let api: WasmBox2D3 | undefined;

export function getBox2D3 (): WasmBox2D3 | undefined {
    return api;
}

export function waitForBox2D3 (): Promise<WasmBox2D3> {
    if (!ready) {
        ready = load().catch((err) => {
            ready = undefined;
            throw err;
        });
    }
    return ready;
}

async function load (): Promise<WasmBox2D3> {
    await ensureWasmModuleReady();
    const { default: binary } = await loadBinary();
    if (!binary) throw new Error(getError(9645));

    let wasm: Box2DExports;
    const imports = {
        env: {
            now: (): number => performance.now(),
            // WasmBox2D3 refreshes detached views on access.
            emscripten_notify_memory_growth (): void {},
            warn (offset: number): void {
                const bytes = new Uint8Array(wasm.memory.buffer);
                let message = '';
                for (let i = offset; bytes[i]; ++i) message += String.fromCharCode(bytes[i]);
                warnID(9648, message);
            },
        },
    };
    wasm = typeof binary === 'string'
        ? (await instantiateWasm(binary, imports)).instance.exports as Box2DExports
        : binary(imports);
    wasm._initialize();
    api = new WasmBox2D3(wasm);
    return api;
}
