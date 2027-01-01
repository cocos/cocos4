import { MeshBuffer } from '../../cocos/2d/renderer/mesh-buffer';
import { vfmtPosUvColor } from '../../cocos/2d/renderer/vertex-format';
import { sys } from '../../cocos/core';
import { deviceManager } from '../../cocos/gfx';

const meshBuffer = new MeshBuffer();
meshBuffer.initialize(deviceManager.gfxDevice, vfmtPosUvColor, 1024, 2048);

test('basic', () => {
    expect(meshBuffer.vertexOffset).toBe(0);
    expect(meshBuffer.byteOffset).toBe(0);
    expect(meshBuffer.indexOffset).toBe(0);
    expect(meshBuffer.attributes).toBe(vfmtPosUvColor);
    // TODO. initialized vData.length should be 256 * 9
    expect(meshBuffer.vData.length).toBe(1024);
    expect(meshBuffer.iData.length).toBe(2048);

    meshBuffer.byteOffset = Float32Array.BYTES_PER_ELEMENT * 36;
    meshBuffer.vertexOffset = 4;
    meshBuffer.indexOffset = 6;
    meshBuffer.setDirty();
    expect(meshBuffer.dirty).toBe(true);
    meshBuffer.uploadBuffers();
    expect(meshBuffer.dirty).toBe(false);

    // Reset do not affect offsets
    meshBuffer.reset();
    expect(meshBuffer.vertexOffset).toBe(4);
    expect(meshBuffer.byteOffset).toBe(Float32Array.BYTES_PER_ELEMENT * 36);
    expect(meshBuffer.indexOffset).toBe(6);

    // test checkCapacity
    expect(meshBuffer.checkCapacity(110, 0)).toBe(false);
    expect(meshBuffer.checkCapacity(0, 2048)).toBe(false);
    expect(meshBuffer.checkCapacity(109, 0)).toBe(true);
    expect(meshBuffer.checkCapacity(0, 2042)).toBe(true);
});

describe('MeshBuffer.uploadBuffers', () => {
    const device = deviceManager.gfxDevice;
    const originalIOS14 = sys.__isWebIOS14OrIPadOS14Env;
    let buffer: MeshBuffer;

    beforeEach(() => {
        buffer = new MeshBuffer();
        buffer.initialize(device, vfmtPosUvColor, 128, 24);
        buffer.byteOffset = 4 * buffer.vertexFormatBytes;
        buffer.indexOffset = 6;
        buffer.iData.set([0, 1, 2, 1, 3, 2]);
    });

    afterEach(() => {
        sys.__isWebIOS14OrIPadOS14Env = originalIOS14;
        jest.restoreAllMocks();
        buffer.destroy();
    });

    function upload (): void {
        buffer.setDirty();
        buffer.uploadBuffers();
    }

    test('跨帧复用有效范围的视图，并上传原地修改的数据', () => {
        const ia = buffer.requireFreeIA(device);
        const vb = jest.spyOn(ia.vertexBuffers[0], 'update');
        const ib = jest.spyOn(ia.indexBuffer!, 'update');
        upload();
        const vertices = vb.mock.calls[0][0] as Float32Array;
        const indices = ib.mock.calls[0][0] as Uint16Array;
        expect(vertices.buffer).toBe(buffer.vData.buffer);
        expect(vertices.byteLength).toBe(buffer.byteOffset);
        expect(indices.buffer).toBe(buffer.iData.buffer);
        expect(indices.length).toBe(buffer.indexOffset);

        buffer.reset();
        buffer.requireFreeIA(device);
        buffer.vData[0] = 2.5;
        buffer.iData[0] = 3;
        upload();
        expect(vb.mock.calls[1][0]).toBe(vertices);
        expect(ib.mock.calls[1][0]).toBe(indices);
        expect(vertices[0]).toBe(2.5);
        expect(indices[0]).toBe(3);
    });

    test('有效长度和源数组变化时只重建对应视图', () => {
        const ia = buffer.requireFreeIA(device);
        const vb = jest.spyOn(ia.vertexBuffers[0], 'update');
        const ib = jest.spyOn(ia.indexBuffer!, 'update');
        upload();
        buffer.byteOffset *= 2;
        upload();
        expect((vb.mock.calls[1][0] as Float32Array).byteLength).toBe(buffer.byteOffset);
        expect(ib.mock.calls[1][0]).toBe(ib.mock.calls[0][0]);

        buffer.indexOffset = 3;
        upload();
        expect(vb.mock.calls[2][0]).toBe(vb.mock.calls[1][0]);
        expect((ib.mock.calls[2][0] as Uint16Array).length).toBe(3);

        buffer.vData = new Float32Array(128).subarray(2);
        buffer.iData = new Uint16Array(24).subarray(1);
        buffer.vData[0] = 7.5;
        buffer.iData[0] = 1;
        upload();
        const vertices = vb.mock.calls[3][0] as Float32Array;
        const indices = ib.mock.calls[3][0] as Uint16Array;
        expect(vertices.buffer).toBe(buffer.vData.buffer);
        expect(vertices[0]).toBe(7.5);
        expect(indices.buffer).toBe(buffer.iData.buffer);
        expect(indices[0]).toBe(1);
    });

    test('iOS 14 的多个 IA 共享上传视图，扩容失败的 IA 单独复用缩短的顶点视图', () => {
        sys.__isWebIOS14OrIPadOS14Env = true;
        buffer.byteOffset = 8 * buffer.vertexFormatBytes;
        const first = buffer.requireFreeIA(device);
        const second = buffer.requireFreeIA(device);
        const third = buffer.requireFreeIA(device);
        const limited = first.vertexBuffers[0];
        limited.resize(4 * buffer.vertexFormatBytes);
        jest.spyOn(limited, 'resize').mockImplementation(() => {});
        const shortVB = jest.spyOn(limited, 'update');
        const fullVB = jest.spyOn(second.vertexBuffers[0], 'update');
        const otherVB = jest.spyOn(third.vertexBuffers[0], 'update');
        const firstIB = jest.spyOn(first.indexBuffer!, 'update');
        const secondIB = jest.spyOn(second.indexBuffer!, 'update');

        upload();
        upload();
        expect((shortVB.mock.calls[0][0] as Float32Array).byteLength).toBe(limited.size);
        expect((fullVB.mock.calls[0][0] as Float32Array).byteLength).toBe(buffer.byteOffset);
        expect(shortVB.mock.calls[1][0]).toBe(shortVB.mock.calls[0][0]);
        expect(fullVB.mock.calls[1][0]).toBe(fullVB.mock.calls[0][0]);
        expect(otherVB.mock.calls[0][0]).toBe(fullVB.mock.calls[0][0]);
        expect(firstIB.mock.calls[0][0]).toBe(secondIB.mock.calls[0][0]);
    });
});

// test('shrink', () => {
//     expect(meshBuffer.vData.length).toBe(256 * 9 * 4);
//     expect(meshBuffer.iData.length).toBe(256 * 6);
//     meshBuffer.request(2000, 1000);

//     // alloc double buffer
//     expect(meshBuffer.vData.length).toBe(256 * 9 * 4 * 2);
//     expect(meshBuffer.iData.length).toBe(256 * 6 * 2);

//     // can not shrink when mesh buffer is dirty
//     meshBuffer.tryShrink();

//     expect(meshBuffer.vData.length).toBe(256 * 9 * 4 * 2);
//     expect(meshBuffer.iData.length).toBe(256 * 6 * 2);

//     meshBuffer.uploadBuffers();

//     // can not shrink when mesh buffer is full
//     meshBuffer.tryShrink();

//     expect(meshBuffer.vData.length).toBe(256 * 9 * 4 * 2);
//     expect(meshBuffer.iData.length).toBe(256 * 6 * 2);

//     meshBuffer.reset();
//     meshBuffer.request(6, 4);
//     meshBuffer.uploadBuffers();

//     // shrink success, realloc buffer as size / 2
//     meshBuffer.tryShrink();

//     expect(meshBuffer.vData.length).toBe(256 * 9 * 4);
//     expect(meshBuffer.iData.length).toBe(256 * 6);

//     // can not shrink any more
//     meshBuffer.tryShrink();
//     meshBuffer.tryShrink();

//     expect(meshBuffer.vData.length).toBe(256 * 9 * 4);
//     expect(meshBuffer.iData.length).toBe(256 * 6);

// });
