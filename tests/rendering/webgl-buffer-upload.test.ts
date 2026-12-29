import { BufferUsageBit, MemoryUsageBit } from '../../cocos/gfx/base/define';
import { WebGLConstants } from '../../cocos/gfx/gl-constants';
import { WebGLCmdFuncUpdateBuffer } from '../../cocos/gfx/webgl/webgl-commands';
import type { WebGLDevice } from '../../cocos/gfx/webgl/webgl-device';
import type { IWebGLGPUBuffer } from '../../cocos/gfx/webgl/webgl-gpu-objects';
import { WebGL2CmdFuncUpdateBuffer } from '../../cocos/gfx/webgl2/webgl2-commands';
import type { WebGL2Device } from '../../cocos/gfx/webgl2/webgl2-device';
import type { IWebGL2GPUBuffer } from '../../cocos/gfx/webgl2/webgl2-gpu-objects';

describe.each(['WebGL 1', 'WebGL 2'])('%s 缓冲区上传', (backend) => {
    function upload (target: number, source: ArrayBuffer | ArrayBufferView, size: number): ArrayBuffer | ArrayBufferView {
        const gl = { bindBuffer: jest.fn(), bufferSubData: jest.fn<void, [number, number, ArrayBuffer | ArrayBufferView]>() };
        const stateCache = {};
        const device = {
            gl,
            stateCache,
            getStateCache: () => stateCache,
            extensions: { useVAO: false },
        };
        const gpuBuffer = {
            glTarget: target,
            glBuffer: {},
            usage: target === WebGLConstants.ARRAY_BUFFER ? BufferUsageBit.VERTEX : BufferUsageBit.INDEX,
            memUsage: MemoryUsageBit.DEVICE,
            size: 64,
        };
        if (backend === 'WebGL 1') {
            WebGLCmdFuncUpdateBuffer(device as unknown as WebGLDevice, gpuBuffer as IWebGLGPUBuffer, source as ArrayBuffer, 8, size);
        } else {
            WebGL2CmdFuncUpdateBuffer(device as unknown as WebGL2Device, gpuBuffer as IWebGL2GPUBuffer, source as ArrayBuffer, 8, size);
        }
        expect(gl.bufferSubData).toHaveBeenCalledTimes(1);
        const [actualTarget, offset, data] = gl.bufferSubData.mock.calls[0];
        expect(actualTarget).toBe(target);
        expect(offset).toBe(8);
        return data;
    }

    test.each<[number, Float32ArrayConstructor | Uint16ArrayConstructor | Uint32ArrayConstructor]>([
        [WebGLConstants.ARRAY_BUFFER, Float32Array],
        [WebGLConstants.ELEMENT_ARRAY_BUFFER, Uint16Array],
        [WebGLConstants.ELEMENT_ARRAY_BUFFER, Uint32Array],
    ])('目标 %i 从 %p 视图起点按字节上传，复用原始存储', (target, ArrayType) => {
        const bytes = new Uint8Array(64);
        bytes.set([10, 20, 30, 40, 50, 60, 70], 12);
        const source = new ArrayType(bytes.buffer, 12, 10);
        const data = upload(target, source, 6) as ArrayBufferView;
        expect(data.byteLength).toBe(6);
        expect(data.buffer).toBe(bytes.buffer);
        expect(data.byteOffset).toBe(12);
        expect(Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))).toEqual([10, 20, 30, 40, 50, 60]);
    });

    test('部分上传 ArrayBuffer 时直接使用原始存储的前缀', () => {
        const source = new ArrayBuffer(32);
        const data = upload(WebGLConstants.ARRAY_BUFFER, source, 7) as ArrayBufferView;
        expect(data.buffer).toBe(source);
        expect(data.byteOffset).toBe(0);
        expect(data.byteLength).toBe(7);
    });

    test.each([false, true])('Wasm 内存扩容前后按当前视图上传，是否共享内存为 %s', (shared) => {
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared });
        const vertices = new Float32Array(memory.buffer, 16, 8);
        const vertexData = upload(WebGLConstants.ARRAY_BUFFER, vertices, 12) as ArrayBufferView;
        expect(vertexData.buffer).toBe(memory.buffer);
        expect(vertexData.byteOffset).toBe(16);
        expect(vertexData.byteLength).toBe(12);

        // 扩容后重新获取内存视图，并从新增的内存页读取索引。
        memory.grow(1);
        const indices = new Uint16Array(memory.buffer, 65536 + 4, 6);
        indices.set([1, 3, 2, 5]);
        const indexData = upload(WebGLConstants.ELEMENT_ARRAY_BUFFER, indices, 6) as ArrayBufferView;
        expect(indexData.buffer).toBe(memory.buffer);
        expect(indexData.byteOffset).toBe(65536 + 4);
        expect(indexData.byteLength).toBe(6);
        expect(Array.from(new Uint16Array(indexData.buffer, indexData.byteOffset, 3))).toEqual([1, 3, 2]);
    });

    test('上传范围不超过源视图，完整上传保留原视图', () => {
        const source = new Uint16Array(new ArrayBuffer(32), 4, 3);
        const target = WebGLConstants.ELEMENT_ARRAY_BUFFER;
        expect(upload(target, source, 0).byteLength).toBe(0);
        expect(upload(target, source, 6)).toBe(source);
        expect(upload(target, source, 8).byteLength).toBe(6);
    });
});
