/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- The WASM URL is declared in an ambient module.
/// <reference path="./box2d-v3-wasm.d.ts" />
import { instantiateWasm, ensureWasmModuleReady, fetchUrl } from 'pal/wasm';
import { MINIGAME, WASM_SUBPACKAGE, WECHAT } from 'internal:constants';
import { sys } from '../../core';
import type { Box2D3Api, Box2D3Scratch } from './api';
import { createBox2D3Imports } from './lib/imports';

type Box2D3WasmApi = WebAssembly.Exports & Box2D3Api & {
    _initialize?: () => void;
    memory: WebAssembly.Memory;
    b2v3_alloc (bytes: number): number;
    b2v3_free (ptr: number): void;
};

// The mini-game adapter exposes the path-based API used by pal/wasm.
declare const CCWebAssembly: { instantiate?: unknown } | undefined;

function getWasmUrl (): Promise<string> {
    const url = import('external:emscripten/box2d-v3/box2d-v3.wasm').then((module) => module.default);
    return WECHAT && WASM_SUBPACKAGE ? url.catch(findWeChatWasmAsset) : url;
}

async function findWeChatWasmAsset (error: unknown): Promise<string> {
    // WeChat can acknowledge both subpackages without running chunks/game.js.
    // Only subpackaged assets have stable names in ccbuild. Probe the actual package
    // before falling back, and let PAL resolve the loading path exactly once.
    const { fsUtils } = globalThis as typeof globalThis & {
        fsUtils?: { exists (path: string, callback: (exists: boolean) => void): void };
    };
    if (typeof fsUtils?.exists !== 'function') throw error;
    const exists = async (asset: string): Promise<boolean> => {
        const path = await fetchUrl(asset);
        return new Promise<boolean>((resolve) => { fsUtils.exists(path, resolve); });
    };
    const raw = 'assets/box2d-v3.wasm';
    const compressed = `${raw}.br`;
    if (await exists(raw)) return raw;
    if (await exists(compressed)) return compressed;
    throw error;
}

export async function loadBox2D3 (): Promise<Box2D3Api> {
    // Check the actual host too. Some runtimes advertise WASM even if the adapter is missing.
    if (MINIGAME && (typeof CCWebAssembly === 'undefined' || typeof CCWebAssembly?.instantiate !== 'function'
        || !sys.hasFeature(sys.Feature.WASM))) {
        throw new Error('Box2D v3 requires WebAssembly support from the current runtime and its platform adapter.');
    }
    await ensureWasmModuleReady();
    const url = await getWasmUrl();
    if (!url) {
        throw new Error('Box2D v3 requires a build that includes the WASM asset.');
    }
    let api: Box2D3WasmApi;
    const imports = createBox2D3Imports(() => api.memory);
    const result = await instantiateWasm(url, imports);
    api = result.instance.exports as Box2D3WasmApi;
    api._initialize?.();
    return api;
}

export function createScratch (api: Box2D3Api, bytes: number): Box2D3Scratch | null {
    const wasm = api as Box2D3WasmApi;
    const address = wasm.b2v3_alloc(bytes);
    if (!address) return null;
    return {
        address,
        byteOffset: address,
        // A WASM heap growth can replace the buffer after any solver call.
        get buffer (): ArrayBuffer { return wasm.memory.buffer; },
        release (): void { wasm.b2v3_free(address); },
    };
}
