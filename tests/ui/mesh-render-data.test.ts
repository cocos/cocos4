import { MeshRenderData } from '../../cocos/2d/renderer/render-data';
import { Buffer, BufferSource, BufferUsageBit, MemoryUsageBit, deviceManager } from '../../cocos/gfx';
import { WebGLConstants } from '../../cocos/gfx/gl-constants';
import { WebGLCmdFuncUpdateBuffer } from '../../cocos/gfx/webgl/webgl-commands';
import type { WebGLDevice } from '../../cocos/gfx/webgl/webgl-device';
import type { IWebGLGPUBuffer } from '../../cocos/gfx/webgl/webgl-gpu-objects';
import { WebGL2CmdFuncUpdateBuffer } from '../../cocos/gfx/webgl2/webgl2-commands';
import type { WebGL2Device } from '../../cocos/gfx/webgl2/webgl2-device';
import type { IWebGL2GPUBuffer } from '../../cocos/gfx/webgl2/webgl2-gpu-objects';

describe('MeshRenderData.uploadBuffers', () => {
    function getPrivateBuffers (rd: MeshRenderData): { vertexBuffer: Buffer; indexBuffer: Buffer } {
        const internal = rd as unknown as {
            _vertexBuffers: Buffer[];
            _indexBuffer: Buffer;
        };
        return {
            vertexBuffer: internal._vertexBuffers[0],
            indexBuffer: internal._indexBuffer,
        };
    }

    function getCachedViews (rd: MeshRenderData): {
        vertexUploadView: Float32Array | null;
        indexUploadView: Uint16Array | null;
    } {
        const internal = rd as unknown as {
            _vertexUploadView: Float32Array | null;
            _indexUploadView: Uint16Array | null;
        };
        return {
            vertexUploadView: internal._vertexUploadView,
            indexUploadView: internal._indexUploadView,
        };
    }

    test('passes exact-sized TypedArray views and reuses them across frames and reset()', () => {
        const rd = MeshRenderData.add();
        rd.requestIA(deviceManager.gfxDevice);
        const { vertexBuffer, indexBuffer } = getPrivateBuffers(rd);
        const vbUpdate = jest.spyOn(vertexBuffer, 'update');
        const ibUpdate = jest.spyOn(indexBuffer, 'update');

        rd.request(4, 6);
        rd.vData[0] = 1.5;
        rd.iData[5] = 3;
        rd.uploadBuffers();

        expect(vbUpdate).toHaveBeenCalledTimes(1);
        expect(ibUpdate).toHaveBeenCalledTimes(1);

        const [vView1, vSize1] = vbUpdate.mock.calls[0];
        const [iView1, iSize1] = ibUpdate.mock.calls[0];
        const expectedVBytes = 4 * rd.stride;
        const expectedIBytes = 6 * Uint16Array.BYTES_PER_ELEMENT;

        expect(vView1).toBeInstanceOf(Float32Array);
        expect((vView1 as Float32Array).buffer).toBe(rd.vData.buffer);
        expect((vView1 as Float32Array).byteOffset).toBe(0);
        expect((vView1 as Float32Array).byteLength).toBe(expectedVBytes);
        expect((vView1 as Float32Array).byteLength).toBeLessThan(rd.vData.byteLength);
        expect(vSize1).toBe(expectedVBytes);
        expect((vView1 as Float32Array)[0]).toBe(1.5);

        expect(iView1).toBeInstanceOf(Uint16Array);
        expect((iView1 as Uint16Array).buffer).toBe(rd.iData.buffer);
        expect((iView1 as Uint16Array).byteOffset).toBe(0);
        expect((iView1 as Uint16Array).byteLength).toBe(expectedIBytes);
        expect((iView1 as Uint16Array).byteLength).toBeLessThan(rd.iData.byteLength);
        expect(iSize1).toBe(expectedIBytes);
        expect((iView1 as Uint16Array)[5]).toBe(3);

        // Typical ParticleSystem2D frame loop: reset() -> request() same count -> uploadBuffers()
        rd.reset();
        rd.request(4, 6);
        rd.vData[0] = 2.25;
        rd.uploadBuffers();

        expect(vbUpdate).toHaveBeenCalledTimes(2);
        expect(ibUpdate).toHaveBeenCalledTimes(2);
        expect(vbUpdate.mock.calls[1][0]).toBe(vView1);
        expect(ibUpdate.mock.calls[1][0]).toBe(iView1);
        expect((vbUpdate.mock.calls[1][0] as Float32Array)[0]).toBe(2.25);

        vbUpdate.mockRestore();
        ibUpdate.mockRestore();
        MeshRenderData.remove(rd);
    });

    test('rebuilds cached views when vertex or index count changes', () => {
        const rd = MeshRenderData.add();
        rd.requestIA(deviceManager.gfxDevice);
        const { vertexBuffer, indexBuffer } = getPrivateBuffers(rd);
        const vbUpdate = jest.spyOn(vertexBuffer, 'update');
        const ibUpdate = jest.spyOn(indexBuffer, 'update');

        rd.request(4, 6);
        rd.uploadBuffers();
        const vViewSmall = vbUpdate.mock.calls[0][0] as Float32Array;
        const iViewSmall = ibUpdate.mock.calls[0][0] as Uint16Array;

        rd.reset();
        rd.request(8, 12);
        rd.uploadBuffers();
        const vViewLarge = vbUpdate.mock.calls[1][0] as Float32Array;
        const iViewLarge = ibUpdate.mock.calls[1][0] as Uint16Array;

        expect(vViewLarge).not.toBe(vViewSmall);
        expect(iViewLarge).not.toBe(iViewSmall);
        expect(vViewLarge.byteLength).toBe(8 * rd.stride);
        expect(vbUpdate.mock.calls[1][1]).toBe(8 * rd.stride);
        expect(iViewLarge.byteLength).toBe(12 * Uint16Array.BYTES_PER_ELEMENT);
        expect(ibUpdate.mock.calls[1][1]).toBe(12 * Uint16Array.BYTES_PER_ELEMENT);

        // Subsequent upload with the new steady count reuses the rebuilt views
        rd.uploadBuffers();
        expect(vbUpdate.mock.calls[2][0]).toBe(vViewLarge);
        expect(ibUpdate.mock.calls[2][0]).toBe(iViewLarge);

        vbUpdate.mockRestore();
        ibUpdate.mockRestore();
        MeshRenderData.remove(rd);
    });

    test('releases cached views on _reallocBuffer() and clear() and rebinds to new backing buffers', () => {
        const rd = MeshRenderData.add();
        rd.requestIA(deviceManager.gfxDevice);
        const { vertexBuffer, indexBuffer } = getPrivateBuffers(rd);
        const vbUpdate = jest.spyOn(vertexBuffer, 'update');
        const ibUpdate = jest.spyOn(indexBuffer, 'update');

        rd.request(4, 6);
        rd.vData[0] = 7.5;
        rd.iData[0] = 2;
        rd.uploadBuffers();
        const initialVBuf = rd.vData.buffer;
        const initialIBuf = rd.iData.buffer;

        // Exceed initial 256-quad capacity (1024 vertices / 1536 indices) to trigger _reallocBuffer()
        expect(rd.request(1200, 1800)).toBe(true);
        expect(rd.vData.buffer).not.toBe(initialVBuf);
        expect(rd.iData.buffer).not.toBe(initialIBuf);
        expect(getCachedViews(rd)).toEqual({ vertexUploadView: null, indexUploadView: null });

        rd.uploadBuffers();
        const grownVView = vbUpdate.mock.calls[1][0] as Float32Array;
        const grownIView = ibUpdate.mock.calls[1][0] as Uint16Array;
        expect(grownVView.buffer).toBe(rd.vData.buffer);
        expect(grownVView.byteLength).toBe(1204 * rd.stride);
        expect(grownVView[0]).toBe(7.5);
        expect(grownIView.buffer).toBe(rd.iData.buffer);
        expect(grownIView.byteLength).toBe(1806 * Uint16Array.BYTES_PER_ELEMENT);
        expect(grownIView[0]).toBe(2);

        vbUpdate.mockRestore();
        ibUpdate.mockRestore();

        // clear() must drop cached upload views so old backing buffers can be GC'd
        const grownVBuf = rd.vData.buffer;
        const grownIBuf = rd.iData.buffer;
        rd.clear();
        expect(getCachedViews(rd)).toEqual({ vertexUploadView: null, indexUploadView: null });
        expect(rd.vData.buffer).not.toBe(grownVBuf);
        expect(rd.iData.buffer).not.toBe(grownIBuf);

        // Re-initialize after clear() and confirm views bind to the freshly allocated buffers
        rd.requestIA(deviceManager.gfxDevice);
        const nextBuffers = getPrivateBuffers(rd);
        const nextVbUpdate = jest.spyOn(nextBuffers.vertexBuffer, 'update');
        const nextIbUpdate = jest.spyOn(nextBuffers.indexBuffer, 'update');

        rd.request(4, 6);
        rd.uploadBuffers();
        expect((nextVbUpdate.mock.calls[0][0] as Float32Array).buffer).toBe(rd.vData.buffer);
        expect((nextIbUpdate.mock.calls[0][0] as Uint16Array).buffer).toBe(rd.iData.buffer);

        nextVbUpdate.mockRestore();
        nextIbUpdate.mockRestore();
        MeshRenderData.remove(rd);
    });

    test('handles early return when empty/uninitialized and detects external buffer replacement', () => {
        const rd = MeshRenderData.add();

        // Uninitialized GPU buffers and zero byteLength
        rd.uploadBuffers();
        expect(getCachedViews(rd)).toEqual({ vertexUploadView: null, indexUploadView: null });

        rd.requestIA(deviceManager.gfxDevice);
        const { vertexBuffer, indexBuffer } = getPrivateBuffers(rd);
        const vbUpdate = jest.spyOn(vertexBuffer, 'update');
        const ibUpdate = jest.spyOn(indexBuffer, 'update');

        // Zero byteLength still returns early
        rd.uploadBuffers();
        expect(vbUpdate).not.toHaveBeenCalled();
        expect(ibUpdate).not.toHaveBeenCalled();

        rd.request(4, 6);
        rd.uploadBuffers();
        const firstVView = vbUpdate.mock.calls[0][0] as Float32Array;
        const firstIView = ibUpdate.mock.calls[0][0] as Uint16Array;

        // External replacement of public vData / iData with same lengths must invalidate cached views
        const replacedVData = new Float32Array(rd.vData.length);
        const replacedIData = new Uint16Array(rd.iData.length);
        replacedVData[0] = 9.25;
        replacedIData[0] = 1;
        rd.vData = replacedVData;
        rd.iData = replacedIData;

        rd.uploadBuffers();
        const nextVView = vbUpdate.mock.calls[1][0] as Float32Array;
        const nextIView = ibUpdate.mock.calls[1][0] as Uint16Array;

        expect(nextVView).not.toBe(firstVView);
        expect(nextVView.buffer).toBe(replacedVData.buffer);
        expect(nextVView[0]).toBe(9.25);
        expect(nextIView).not.toBe(firstIView);
        expect(nextIView.buffer).toBe(replacedIData.buffer);
        expect(nextIView[0]).toBe(1);

        vbUpdate.mockRestore();
        ibUpdate.mockRestore();
        MeshRenderData.remove(rd);
    });

    test.each(['WebGL1', 'WebGL2'] as const)(
        'uploads exact bytes through %s command path without ArrayBuffer.slice copies',
        (backend) => {
            const rd = MeshRenderData.add();
            rd.requestIA(deviceManager.gfxDevice);
            const { vertexBuffer, indexBuffer } = getPrivateBuffers(rd);

            const uploads: Array<{ target: number; offset: number; data: BufferSource; floats?: number[]; indices?: number[] }> = [];
            const gl = {
                bindBuffer: jest.fn(),
                bufferData: jest.fn(),
                bufferSubData: jest.fn((target: number, offset: number, data: BufferSource) => {
                    const record: { target: number; offset: number; data: BufferSource; floats?: number[]; indices?: number[] } = {
                        target,
                        offset,
                        data,
                    };
                    if (data instanceof Float32Array) {
                        record.floats = [data[0], data[data.length - 1]];
                    } else if (data instanceof Uint16Array) {
                        record.indices = data.length > 0 ? [data[0], data[data.length - 1]] : [];
                    }
                    uploads.push(record);
                }),
            };
            const stateCache = {
                glVAO: null,
                glArrayBuffer: null,
                glElementArrayBuffer: null,
                glUniformBuffer: null,
            };
            const mockDevice = {
                gl,
                stateCache,
                getStateCache: () => stateCache,
                extensions: { useVAO: false },
            };

            const gpuVB = {
                usage: BufferUsageBit.VERTEX | BufferUsageBit.TRANSFER_DST,
                memUsage: MemoryUsageBit.DEVICE,
                size: vertexBuffer.size,
                glTarget: WebGLConstants.ARRAY_BUFFER,
                glBuffer: { id: 'vb' },
            };
            const gpuIB = {
                usage: BufferUsageBit.INDEX | BufferUsageBit.TRANSFER_DST,
                memUsage: MemoryUsageBit.DEVICE,
                size: indexBuffer.size,
                glTarget: WebGLConstants.ELEMENT_ARRAY_BUFFER,
                glBuffer: { id: 'ib' },
            };

            const origVbResize = vertexBuffer.resize.bind(vertexBuffer);
            const origIbResize = indexBuffer.resize.bind(indexBuffer);
            const vbResize = jest.spyOn(vertexBuffer, 'resize').mockImplementation((size: number) => {
                origVbResize(size);
                gpuVB.size = size;
            });
            const ibResize = jest.spyOn(indexBuffer, 'resize').mockImplementation((size: number) => {
                origIbResize(size);
                gpuIB.size = size;
            });

            const forwardUpdate = (gpuBuf: typeof gpuVB, buf: Readonly<BufferSource>, size?: number): void => {
                const buffSize = size !== undefined ? size : (buf as ArrayBufferView).byteLength;
                if (backend === 'WebGL1') {
                    WebGLCmdFuncUpdateBuffer(
                        mockDevice as unknown as WebGLDevice,
                        gpuBuf as unknown as IWebGLGPUBuffer,
                        buf,
                        0,
                        buffSize,
                    );
                } else {
                    WebGL2CmdFuncUpdateBuffer(
                        mockDevice as unknown as WebGL2Device,
                        gpuBuf as unknown as IWebGL2GPUBuffer,
                        buf,
                        0,
                        buffSize,
                    );
                }
            };

            const vbUpdate = jest.spyOn(vertexBuffer, 'update').mockImplementation((buf, size) => {
                forwardUpdate(gpuVB, buf, size);
            });
            const ibUpdate = jest.spyOn(indexBuffer, 'update').mockImplementation((buf, size) => {
                forwardUpdate(gpuIB, buf, size);
            });

            const abSliceSpy = jest.spyOn(ArrayBuffer.prototype, 'slice');
            const f32SliceSpy = jest.spyOn(Float32Array.prototype, 'slice');
            const u16SliceSpy = jest.spyOn(Uint16Array.prototype, 'slice');

            try {
                // 1. Partial capacity upload (4 vertices / 6 indices out of 256-quad backing buffer)
                rd.request(4, 6);
                rd.vData[0] = 1.5;
                rd.vData[4 * rd.floatStride - 1] = -2.25;
                rd.iData[0] = 0;
                rd.iData[5] = 3;
                rd.uploadBuffers();

                expect(uploads).toHaveLength(2);
                expect(uploads[0].target).toBe(WebGLConstants.ARRAY_BUFFER);
                expect(uploads[0].offset).toBe(0);
                expect(uploads[0].data).toBeInstanceOf(Float32Array);
                expect((uploads[0].data as Float32Array).byteLength).toBe(4 * rd.stride);
                expect(uploads[0].floats).toEqual([1.5, -2.25]);
                expect(uploads[1].target).toBe(WebGLConstants.ELEMENT_ARRAY_BUFFER);
                expect(uploads[1].offset).toBe(0);
                expect(uploads[1].data).toBeInstanceOf(Uint16Array);
                expect((uploads[1].data as Uint16Array).byteLength).toBe(12);
                expect(uploads[1].indices).toEqual([0, 3]);

                // 2. Odd-triangle index count (3 indices = 6 bytes) and zero index count edge cases
                rd.reset();
                rd.request(3, 3);
                rd.iData[0] = 0;
                rd.iData[2] = 2;
                rd.uploadBuffers();
                expect((uploads[3].data as Uint16Array).byteLength).toBe(6);
                expect(uploads[3].indices).toEqual([0, 2]);

                rd.reset();
                rd.request(4, 0);
                rd.uploadBuffers();
                expect((uploads[5].data as Uint16Array).byteLength).toBe(0);
                expect(uploads[5].indices).toEqual([]);

                // 3. Growth past initial 256-quad capacity (_reallocBuffer) preserves old data and uploads exact grown size
                rd.reset();
                rd.request(4, 6);
                rd.vData[0] = 42.5;
                rd.iData[0] = 7;
                expect(rd.request(1200, 1800)).toBe(true);
                rd.vData[1204 * rd.floatStride - 1] = 99.25;
                rd.iData[1805] = 1203;
                rd.uploadBuffers();

                const grownVUpload = uploads[uploads.length - 2];
                const grownIUpload = uploads[uploads.length - 1];
                expect((grownVUpload.data as Float32Array).buffer).toBe(rd.vData.buffer);
                expect((grownVUpload.data as Float32Array).byteLength).toBe(1204 * rd.stride);
                expect(grownVUpload.floats).toEqual([42.5, 99.25]);
                expect((grownIUpload.data as Uint16Array).buffer).toBe(rd.iData.buffer);
                expect((grownIUpload.data as Uint16Array).byteLength).toBe(1806 * Uint16Array.BYTES_PER_ELEMENT);
                expect(grownIUpload.indices).toEqual([7, 1203]);

                // Zero slice() allocations across every upload scenario
                expect(abSliceSpy).not.toHaveBeenCalled();
                expect(f32SliceSpy).not.toHaveBeenCalled();
                expect(u16SliceSpy).not.toHaveBeenCalled();
                expect(gl.bufferData).not.toHaveBeenCalled();
            } finally {
                abSliceSpy.mockRestore();
                f32SliceSpy.mockRestore();
                u16SliceSpy.mockRestore();
                vbResize.mockRestore();
                ibResize.mockRestore();
                vbUpdate.mockRestore();
                ibUpdate.mockRestore();
                MeshRenderData.remove(rd);
            }
        },
    );
});
