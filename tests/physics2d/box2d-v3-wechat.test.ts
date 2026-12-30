import { sys } from '../../cocos/core';
import { waitForBox2D3 } from '../../cocos/physics-2d/box2d-v3/instantiate';

const pal = require('pal/wasm') as typeof import('pal/wasm');
const host = globalThis as typeof globalThis & { CCWebAssembly?: unknown; fsUtils?: unknown };
const external = 'external:emscripten/box2d-v3/box2d-v3.wasm';

test('WeChat can load a subpackaged binary when the URL module was not registered', async () => {
    const previous = { adapter: host.CCWebAssembly, fs: host.fsUtils };
    const urlModule = require(external);
    const original = Object.getOwnPropertyDescriptor(urlModule, 'default')!;
    const url = jest.fn((): string => { throw new Error('module not registered'); });
    Object.defineProperty(urlModule, 'default', { configurable: true, get: url });
    const fetchUrl = pal.fetchUrl;
    Object.assign(pal, { fetchUrl: async (asset: string) => `cocos-js/${asset}` });
    const instantiate = jest.spyOn(pal, 'instantiateWasm').mockRejectedValue(new Error('invalid binary'));
    jest.spyOn(sys, 'hasFeature').mockReturnValue(true);
    try {
        host.CCWebAssembly = { instantiate: WebAssembly.instantiate };
        let present = '';
        const exists = jest.fn((path: string, done: (ok: boolean) => void) => done(path === present));
        host.fsUtils = { exists };
        await expect(waitForBox2D3()).rejects.toThrow('module not registered');
        expect(instantiate).not.toHaveBeenCalled();

        for (const asset of ['assets/box2d-v3.wasm', 'assets/box2d-v3.wasm.br']) {
            present = `cocos-js/${asset}`;
            instantiate.mockClear();
            await expect(waitForBox2D3()).rejects.toThrow('invalid binary');
            expect(instantiate).toHaveBeenCalledTimes(1);
            expect(instantiate).toHaveBeenCalledWith(asset, expect.any(Object));
        }

        url.mockReturnValue('assets/from-chunk.wasm');
        exists.mockClear();
        await expect(waitForBox2D3()).rejects.toThrow('invalid binary');
        expect(instantiate).toHaveBeenLastCalledWith('assets/from-chunk.wasm', expect.any(Object));
        expect(exists).not.toHaveBeenCalled();
    } finally {
        Object.defineProperty(urlModule, 'default', original);
        Object.assign(pal, { fetchUrl });
        host.CCWebAssembly = previous.adapter;
        host.fsUtils = previous.fs;
        jest.restoreAllMocks();
    }
});
