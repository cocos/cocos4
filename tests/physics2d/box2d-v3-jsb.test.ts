import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';
import { getBox2D3Api } from '../../cocos/physics-2d/box2d-v3/api';
import { Box2D3World } from '../../cocos/physics-2d/box2d-v3/physics-world';

// Exercise the same module replacement as a native ccbuild without loading V8 in Jest.
jest.mock('../../cocos/physics-2d/box2d-v3/loader', () => jest.requireActual('../../cocos/physics-2d/box2d-v3/loader.jsb'));

test('native v3 requires its JSB binding and shares a JS-owned buffer per world', async () => {
    const host = globalThis as typeof globalThis & { b2v3jsb?: unknown };
    const previous = host.b2v3jsb;
    const pal = require('pal/wasm') as typeof import('pal/wasm');
    const ready = jest.spyOn(pal, 'ensureWasmModuleReady');
    const instantiate = jest.spyOn(pal, 'instantiateWasm');
    const native = {
        b2v3_worldCreate: jest.fn().mockReturnValueOnce(1).mockReturnValueOnce(2),
        b2v3_worldDestroy: jest.fn(),
        b2v3_worldGravity: jest.fn(),
    };
    try {
        for (const invalid of [undefined, null, {}]) {
            host.b2v3jsb = invalid;
            await expect(waitForBox2D3()).rejects.toThrow(/USE_BOX2D_V3/);
            expect(getBox2D3Api).toThrow(/not initialized/);
        }
        host.b2v3jsb = native;
        const loading = waitForBox2D3();
        await loading;
        expect(waitForBox2D3()).toBe(loading);
        expect(getBox2D3Api()).toBe(native);
        const first = new Box2D3World();
        const second = new Box2D3World();
        expect(first.scratch).toBeInstanceOf(ArrayBuffer);
        expect(first.scratch).toBe(first.floats.buffer);
        expect(first.scratch).toBe(first.uints.buffer);
        expect(first.scratch).not.toBe(second.scratch);
        expect(first.floats.length).toBeGreaterThanOrEqual(16);
        first.uints[0] = 0x3f800000;
        expect(first.floats[0]).toBe(1);
        expect(second.floats[0]).toBe(0);
        first.setGravity({ x: 0, y: -7 });
        expect(native.b2v3_worldGravity).toHaveBeenCalledWith(1, 0, -7);
        first.destroy();
        first.destroy();
        second.destroy();
        expect(native.b2v3_worldDestroy.mock.calls).toEqual([[1], [2]]);
        expect(ready).not.toHaveBeenCalled();
        expect(instantiate).not.toHaveBeenCalled();
    } finally {
        if (previous === undefined) delete host.b2v3jsb;
        else host.b2v3jsb = previous;
        jest.restoreAllMocks();
    }
});
