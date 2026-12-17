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
import { MINIGAME, NATIVE, WASM_SUBPACKAGE, WECHAT } from 'internal:constants';
import { sys } from '../../core';
import { Game, game } from '../../game';
import { selector } from '../framework';
import { setBox2D3Api } from './api';
import type { Box2D3Api } from './api';
import { createBox2D3Imports } from './lib/imports';
import { Box2D3World } from './physics-world';
import { Box2D3RigidBody } from './rigid-body';
import { Box2D3BoxShape, Box2D3CapsuleShape, Box2D3CircleShape, Box2D3PolygonShape } from './shapes';
import {
    Box2D3DistanceJoint,
    Box2D3FixedJoint,
    Box2D3HingeJoint,
    Box2D3SliderJoint,
    Box2D3SpringJoint,
    Box2D3UnsupportedJoint,
    Box2D3WheelJoint,
} from './joints';

// The mini-game adapter exposes the path-based API used by pal/wasm.
declare const CCWebAssembly: { instantiate?: unknown } | undefined;

let initialization: Promise<void> | undefined;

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

/**
 * @en Preload the Box2D v3 WASM module. It also loads automatically at startup in v3 builds.
 * @zh 预加载 Box2D v3 的 WASM 模块。选择 v3 的项目也会在启动时自动加载。
 */
export function waitForBox2D3 (): Promise<void> {
    if (!initialization) {
        initialization = Promise.resolve().then(async () => {
            // Check the actual host too. Some runtimes advertise WASM even if the adapter is missing.
            if ((MINIGAME && (typeof CCWebAssembly === 'undefined' || typeof CCWebAssembly?.instantiate !== 'function'))
                || (NATIVE && (typeof WebAssembly === 'undefined' || typeof WebAssembly.instantiate !== 'function'))
                || ((MINIGAME || NATIVE) && !sys.hasFeature(sys.Feature.WASM))) {
                throw new Error('Box2D v3 requires WebAssembly support from the current runtime and its platform adapter.');
            }
            await ensureWasmModuleReady();
            const url = await getWasmUrl();
            if (!url) {
                throw new Error('Box2D v3 requires a build that includes the WASM asset.');
            }
            let api: Box2D3Api;
            const imports = createBox2D3Imports(() => api.memory);
            const result = await instantiateWasm(url, imports);
            api = result.instance.exports as Box2D3Api;
            api._initialize?.();
            setBox2D3Api(api);
        }).catch((error: unknown) => {
            initialization = undefined;
            throw error;
        });
    }
    return initialization;
}

game.onPreSubsystemInitDelegate.add(() => (selector.id === 'box2d-v3' ? waitForBox2D3() : undefined));

game.once(Game.EVENT_PRE_SUBSYSTEM_INIT, () => {
    selector.register('box2d-v3', {
        PhysicsWorld: Box2D3World,
        RigidBody: Box2D3RigidBody,
        BoxShape: Box2D3BoxShape,
        CircleShape: Box2D3CircleShape,
        PolygonShape: Box2D3PolygonShape,
        CapsuleShape: Box2D3CapsuleShape,
        DistanceJoint: Box2D3DistanceJoint,
        FixedJoint: Box2D3FixedJoint,
        SpringJoint: Box2D3SpringJoint,
        SliderJoint: Box2D3SliderJoint,
        WheelJoint: Box2D3WheelJoint,
        HingeJoint: Box2D3HingeJoint,
        MouseJoint: Box2D3UnsupportedJoint,
        RelativeJoint: Box2D3UnsupportedJoint,
    });
});
