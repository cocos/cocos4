import { BufferUsageBit } from '../../../cocos/gfx/base/define';
import type { Buffer } from '../../../cocos/gfx/base/buffer';
import type { Device } from '../../../cocos/gfx/base/device';

jest.mock('../../../cocos/core', () => ({ cclegacy: {} }));
jest.mock('../../../cocos/gfx/device-manager', () => ({}));
jest.mock('../../../cocos/gfx/deprecated-3.0.0', () => ({}));

function loadDevice (nativeReadBuffer?: jest.Mock): Device {
    class NativeDevice {}
    if (nativeReadBuffer) {
        Object.assign(NativeDevice.prototype, { readBuffer: nativeReadBuffer });
    }

    const previous = Object.getOwnPropertyDescriptor(globalThis, 'gfx');
    Object.defineProperty(globalThis, 'gfx', { configurable: true, value: { Device: NativeDevice } });
    try {
        jest.isolateModules(() => {
            jest.requireActual('../../../cocos/gfx/index.jsb');
        });
    } finally {
        if (previous) {
            Object.defineProperty(globalThis, 'gfx', previous);
        } else {
            Reflect.deleteProperty(globalThis, 'gfx');
        }
    }
    return new NativeDevice() as Device;
}

function source (overrides: Record<string, unknown> = {}): Buffer {
    return { usage: BufferUsageBit.TRANSFER_SRC, size: 12, ...overrides } as Buffer;
}

describe('JSB device buffer readback', () => {
    const read = jest.fn();
    const device = loadDevice(read);

    beforeEach(() => {
        read.mockReset();
    });

    test('forwards the remaining byte range with the native device as receiver', async () => {
        const buffer = source();
        const data = new Uint32Array([0, 0xFFFFFFFF]).buffer;
        const result = device.readBuffer(buffer, 4);
        expect(read.mock.instances[0]).toBe(device);
        expect(read).toHaveBeenCalledWith(buffer, 4, 8, expect.any(Function));
        read.mock.calls[0][3](data);
        expect(await result).toBe(data);
    });

    test('defaults to the entire buffer and allows empty ranges', async () => {
        read.mockImplementation((_buffer, _offset, size, done) => done(new ArrayBuffer(size)));
        const buffer = source();
        expect((await device.readBuffer(buffer)).byteLength).toBe(12);
        expect(read).toHaveBeenCalledWith(buffer, 0, 12, expect.any(Function));
        expect((await device.readBuffer(buffer, 12, 0)).byteLength).toBe(0);
    });

    test.each([[2, 4], [12, 4]])(
        'rejects offset %s / size %s before dispatching a native read', async (offset, size) => {
            await expect(device.readBuffer(source(), offset, size)).rejects.toThrow(RangeError);
            expect(read).not.toHaveBeenCalled();
        },
    );

    test('rejects invalid sources and ranges that would truncate in the native binding', async () => {
        await expect(device.readBuffer(source({ usage: BufferUsageBit.STORAGE }))).rejects.toThrow(RangeError);
        await expect(device.readBuffer(source({ size: 0 }))).rejects.toThrow(RangeError);

        const large = source({ size: 0x100000004 });
        await expect(device.readBuffer(large, 0x100000000, 4)).rejects.toThrow(RangeError);
        await expect(device.readBuffer(large)).rejects.toThrow(RangeError);
        expect(read).not.toHaveBeenCalled();
    });

    test('leaves missing bindings detectable and rejects exceptions and failed device callbacks', async () => {
        expect(loadDevice().readBuffer).toBeUndefined();
        read.mockImplementationOnce(() => { throw new Error('binding failure'); });
        await expect(device.readBuffer(source())).rejects.toThrow('binding failure');
        read.mockImplementationOnce((_buffer, _offset, _size, done) => done(null));
        await expect(device.readBuffer(source())).rejects.toThrow(/failed/i);
    });
});
