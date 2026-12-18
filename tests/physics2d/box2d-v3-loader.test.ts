import { sys } from '../../cocos/core';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { getBox2D3Api } from '../../cocos/physics-2d/box2d-v3/api';

const pal = require('pal/wasm') as typeof import('pal/wasm');
const host = globalThis as typeof globalThis & { CCWebAssembly?: unknown };

// Keep the real v3 binary. The game host loads a path through its own adapter.
test('a mini-game checks the adapter before loading, waits for subpackages and can retry a failed load', async () => {
    const previous = host.CCWebAssembly;
    const ready = jest.spyOn(pal, 'ensureWasmModuleReady');
    const instantiate = jest.spyOn(pal, 'instantiateWasm');
    const supported = jest.spyOn(sys, 'hasFeature').mockReturnValue(true);
    try {
        for (const invalid of [undefined, null, {}]) {
            host.CCWebAssembly = invalid;
            await expect(waitForBox2D3()).rejects.toThrow(/WebAssembly support/);
        }
        host.CCWebAssembly = { instantiate: WebAssembly.instantiate };
        supported.mockReturnValueOnce(false);
        await expect(waitForBox2D3()).rejects.toThrow(/WebAssembly support/);
        expect(ready).not.toHaveBeenCalled();
        expect(instantiate).not.toHaveBeenCalled();

        ready.mockRejectedValueOnce(new Error('subpackage failed'));
        await expect(waitForBox2D3()).rejects.toThrow('subpackage failed');
        expect(instantiate).not.toHaveBeenCalled();

        instantiate.mockRejectedValueOnce(new Error('asset missing'));
        await expect(waitForBox2D3()).rejects.toThrow('asset missing');
        expect(getBox2D3Api).toThrow(/not initialized/);

        let release!: () => void;
        ready.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
        const loading = waitForBox2D3();
        expect(waitForBox2D3()).toBe(loading);
        await Promise.resolve();
        expect(ready).toHaveBeenCalledTimes(3);
        expect(instantiate).toHaveBeenCalledTimes(1);
        release();
        await loading;
        expect(waitForBox2D3()).toBe(loading);
        expect(instantiate).toHaveBeenCalledTimes(2);
        const api = getBox2D3Api();
        const world = api.b2v3_worldCreate(0, -10, 1);
        expect(world).toBeGreaterThan(0);
        api.b2v3_worldDestroy(world);
    } finally {
        if (previous === undefined) delete host.CCWebAssembly;
        else host.CCWebAssembly = previous;
        jest.restoreAllMocks();
    }
});
