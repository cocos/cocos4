import { API, BufferUsageBit, DeviceInfo, Feature, GeneralBarrierInfo, Size } from '../../../cocos/gfx/base/define';
import { Buffer } from '../../../cocos/gfx/base/buffer';
import { Device } from '../../../cocos/gfx/base/device';
import type { PipelineState } from '../../../cocos/gfx/base/pipeline-state';
import {
    createComputeContext, resetIndexedIndirectDraw, submitComputeBatch, supportsComputeIndirectCounter, updateIndirectBuffer,
} from '../../../cocos/gfx/compute-utils';
import { WebGPUDevice } from '../../../cocos/gfx/webgpu/webgpu-device';
import { WebGPUDeviceManager } from '../../../cocos/gfx/webgpu/define';

jest.mock('../../../cocos/gfx/webgpu/instantiated', () => ({
    waitForWebGPUWasmInstantiation: (): Promise<void> => Promise.resolve(),
}));

function restoreProp (target: object, key: string, desc: PropertyDescriptor | undefined): void {
    if (desc) {
        Object.defineProperty(target, key, desc);
    } else {
        Reflect.deleteProperty(target, key);
    }
}

describe('WebGPU device compute limits and capabilities', () => {
    const MiB = 1024 * 1024;
    const adapterLimits = {
        maxVertexAttributes: 32, maxSampledTexturesPerShaderStage: 32, maxBufferSize: 2048 * MiB,
        maxStorageBufferBindingSize: 1024 * MiB, maxUniformBufferBindingSize: 65536, maxTextureDimension2D: 8192,
        maxTextureArrayLayers: 256, maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256,
    };
    const deviceLimits = {
        maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16, maxBufferSize: 512 * MiB,
        maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 256 * MiB, maxComputeWorkgroupStorageSize: 16384,
        maxComputeInvocationsPerWorkgroup: 256, maxComputeWorkgroupSizeX: 256, maxComputeWorkgroupSizeY: 128,
        maxComputeWorkgroupSizeZ: 64, maxComputeWorkgroupsPerDimension: 65535,
    };
    let oldGPU: PropertyDescriptor | undefined;
    let oldCanvas: HTMLCanvasElement;
    let oldDevice: WebGPUDevice;

    beforeEach(() => {
        oldGPU = Object.getOwnPropertyDescriptor(navigator, 'gpu');
        oldCanvas = Device.canvas;
        oldDevice = WebGPUDeviceManager.instance;
        Device.canvas = { getContext: () => ({}) } as unknown as HTMLCanvasElement;
    });

    afterEach(() => {
        restoreProp(navigator, 'gpu', oldGPU);
        Device.canvas = oldCanvas;
        WebGPUDeviceManager.setInstance(oldDevice);
        jest.restoreAllMocks();
    });

    test('requests a 1024 MiB storage limit and reports enabled device capabilities', async () => {
        const adapter = {
            limits: adapterLimits, features: new Set(['float32-filterable']), info: { vendor: 't', device: 't', description: 't' },
            requestDevice: jest.fn(() => Promise.resolve({ limits: deviceLimits })),
        };
        Object.defineProperty(navigator, 'gpu', {
            configurable: true,
            value: { requestAdapter: () => Promise.resolve(adapter), getPreferredCanvasFormat: () => 'rgba8unorm' },
        });
        const device = new WebGPUDevice();
        const stop = new Error('Stop after capability initialization');
        jest.spyOn(device as unknown as { initFormatFeatures: () => void }, 'initFormatFeatures').mockImplementation(() => {
            throw stop;
        });

        await expect(device.initialize(new DeviceInfo())).rejects.toBe(stop);
        expect(adapter.requestDevice).toHaveBeenCalledWith({
            requiredLimits: expect.objectContaining({
                maxVertexAttributes: adapterLimits.maxVertexAttributes,
                maxSampledTexturesPerShaderStage: adapterLimits.maxSampledTexturesPerShaderStage,
                maxBufferSize: adapterLimits.maxBufferSize,
                maxStorageBufferBindingSize: adapterLimits.maxStorageBufferBindingSize,
            }),
            requiredFeatures: ['float32-filterable'],
        });
        const caps = device.capabilities;
        expect(caps.maxShaderStorageBufferBindings).toBe(deviceLimits.maxStorageBuffersPerShaderStage);
        expect(caps.maxShaderStorageBlockSize).toBe(deviceLimits.maxStorageBufferBindingSize);
        expect(caps.maxComputeSharedMemorySize).toBe(deviceLimits.maxComputeWorkgroupStorageSize);
        expect(caps.maxComputeWorkGroupInvocations).toBe(deviceLimits.maxComputeInvocationsPerWorkgroup);
        expect(caps.maxComputeWorkGroupSize).toEqual(new Size(256, 128, 64));
        expect(caps.maxComputeWorkGroupCount.x).toBe(deviceLimits.maxComputeWorkgroupsPerDimension);
        expect(device.hasFeature(Feature.COMPUTE_SHADER)).toBe(true);
        expect(device.hasFeature(Feature.DRAW_INDEXED_INDIRECT)).toBe(true);
    });
});

describe('WebGPU buffer readback', () => {
    let oldUsage: PropertyDescriptor | undefined;
    let oldMode: PropertyDescriptor | undefined;

    beforeEach(() => {
        oldUsage = Object.getOwnPropertyDescriptor(globalThis, 'GPUBufferUsage');
        oldMode = Object.getOwnPropertyDescriptor(globalThis, 'GPUMapMode');
        Object.defineProperty(globalThis, 'GPUBufferUsage', { configurable: true, writable: true, value: { COPY_DST: 8, MAP_READ: 1 } });
        Object.defineProperty(globalThis, 'GPUMapMode', { configurable: true, writable: true, value: { READ: 1 } });
    });

    afterEach(() => {
        restoreProp(globalThis, 'GPUBufferUsage', oldUsage);
        restoreProp(globalThis, 'GPUMapMode', oldMode);
        jest.restoreAllMocks();
    });

    function readFixture () {
        let mapped = new ArrayBuffer(0);
        const staging = {
            mapAsync: jest.fn(() => Promise.resolve()),
            getMappedRange: jest.fn(() => mapped),
            unmap: jest.fn(() => new Uint8Array(mapped).fill(0)),
            destroy: jest.fn(),
        };
        const encoder = { copyBufferToBuffer: jest.fn(), finish: jest.fn(() => ({})) };
        const native = {
            createBuffer: jest.fn((info: { size: number }) => {
                mapped = new ArrayBuffer(info.size);
                new Uint8Array(mapped).set(Array.from({ length: info.size }, (_, i) => i + 1));
                return staging;
            }),
            createCommandEncoder: jest.fn(() => encoder),
            queue: { submit: jest.fn() },
        };
        const device = Object.create(WebGPUDevice.prototype) as WebGPUDevice;
        (device as unknown as { _device: unknown })._device = native;
        const handle = {};
        const buffer = { size: 32, usage: BufferUsageBit.TRANSFER_SRC, gpuBuffer: { gpuBuffer: handle, gpuOffset: 256 } } as unknown as Buffer;
        return { device, buffer, handle, native, staging, encoder };
    }

    test('copies byte ranges with gpuOffset, skips staging on zero size and returns an owned copy', async () => {
        const f = readFixture();
        const bytes = await f.device.readBuffer(f.buffer, 4, 8);
        expect(f.native.createBuffer).toHaveBeenCalledWith({ size: 8, usage: 9 });
        expect(f.encoder.copyBufferToBuffer).toHaveBeenCalledWith(f.handle, 260, f.staging, 0, 8);
        expect(Array.from(new Uint8Array(bytes))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(f.staging.unmap).toHaveBeenCalledTimes(1);
        expect(f.staging.destroy).toHaveBeenCalledTimes(1);

        expect((await f.device.readBuffer(f.buffer, 12)).byteLength).toBe(20);
        f.native.createBuffer.mockClear();
        expect((await f.device.readBuffer(f.buffer, 32, 0)).byteLength).toBe(0);
        expect(f.native.createBuffer).not.toHaveBeenCalled();
    });

    test('rejects misaligned and out-of-bounds reads and releases staging on device loss', async () => {
        for (const [offset, size] of [[2, 4], [28, 8]]) {
            const f = readFixture();
            await expect(f.device.readBuffer(f.buffer, offset, size)).rejects.toThrow(RangeError);
            expect(f.native.createBuffer).not.toHaveBeenCalled();
        }

        const failedMap = readFixture();
        failedMap.staging.mapAsync.mockRejectedValue(new Error('device lost'));
        await expect(failedMap.device.readBuffer(failedMap.buffer, 0, 4)).rejects.toThrow('device lost');
        expect(failedMap.staging.destroy).toHaveBeenCalledTimes(1);
    });
});

describe('compute-utils cross-platform helpers', () => {
    afterEach(() => {
        Reflect.deleteProperty(Buffer.prototype, '_updateRaw');
        jest.restoreAllMocks();
    });

    function batchFixture (gfxAPI: API) {
        const cmd = { begin: jest.fn(), bindPipelineState: jest.fn(), submitComputePass: jest.fn(), end: jest.fn(), destroy: jest.fn() };
        const caps = { maxShaderStorageBufferBindings: 6, maxComputeWorkGroupInvocations: 64, maxComputeWorkGroupSize: { x: 64, y: 1, z: 1 } };
        const hasFeature = jest.fn((f: Feature) => f === Feature.COMPUTE_SHADER || f === Feature.DRAW_INDEXED_INDIRECT);
        const device = {
            gfxAPI, capabilities: caps, hasFeature, commandBuffer: cmd,
            createCommandBuffer: jest.fn(() => cmd), getGeneralBarrier: jest.fn((info: GeneralBarrierInfo) => info),
            flushCommands: jest.fn(), queue: { submit: jest.fn() },
        } as unknown as Device;
        return { device, cmd, before: new GeneralBarrierInfo(), after: new GeneralBarrierInfo(), caps, hasFeature };
    }

    test('supportsComputeIndirectCounter enforces native bindings and features across APIs', () => {
        for (const api of [API.VULKAN, API.METAL, API.GLES3]) {
            const { device, hasFeature } = batchFixture(api);
            Reflect.deleteProperty(Buffer.prototype, '_updateRaw');
            expect(supportsComputeIndirectCounter(device, 6, 64)).toBe(false);
            Object.assign(Buffer.prototype, { _updateRaw: jest.fn() });
            expect(supportsComputeIndirectCounter(device, 6, 64)).toBe(false);
            expect(hasFeature).not.toHaveBeenCalledWith(Feature.DRAW_INDEXED_INDIRECT);
            device.readBuffer = jest.fn();
            expect(supportsComputeIndirectCounter(device, 6, 64)).toBe(true);
        }
        const webgl = batchFixture(API.WEBGL2);
        webgl.device.readBuffer = jest.fn();
        expect(supportsComputeIndirectCounter(webgl.device, 6, 64)).toBe(false);
        expect(webgl.hasFeature).not.toHaveBeenCalled();

        const wgpu = batchFixture(API.WEBGPU);
        wgpu.caps.maxShaderStorageBufferBindings = 0;
        expect(supportsComputeIndirectCounter(wgpu.device, 6, 64)).toBe(true);
        wgpu.hasFeature.mockImplementation((f: Feature) => f === Feature.COMPUTE_SHADER);
        expect(supportsComputeIndirectCounter(wgpu.device, 6, 64)).toBe(false);
    });

    test('updateIndirectBuffer and resetIndexedIndirectDraw forward raw views and reset five words', () => {
        const info = { usage: BufferUsageBit.INDIRECT | BufferUsageBit.STORAGE | BufferUsageBit.TRANSFER_DST, size: 20 };
        const nativeBuf = { ...info, update: jest.fn(), _updateRaw: jest.fn() };

        const view = new Uint32Array([42, 6, 0, 0, 0]).subarray(1);
        const webBuf = { ...info, update: jest.fn() };
        updateIndirectBuffer(nativeBuf as unknown as Buffer, view);
        updateIndirectBuffer(webBuf as unknown as Buffer, view);
        expect(nativeBuf._updateRaw.mock.calls[0][0]).toBe(view);
        expect(webBuf.update.mock.calls[0][0]).toBe(view);

        const updates: number[][] = [];
        const resetBuf = { ...info, update: jest.fn(), _updateRaw: jest.fn((d: Uint32Array) => updates.push(Array.from(d))) };
        resetIndexedIndirectDraw(resetBuf as unknown as Buffer, 36);
        resetIndexedIndirectDraw(resetBuf as unknown as Buffer);
        expect(updates).toEqual([[36, 0, 0, 0, 0], [0, 0, 0, 0, 0]]);
        expect(resetBuf.update).not.toHaveBeenCalled();
    });

    test('submitComputeBatch handles barriers, Metal borrowed cmd, WebGPU submitted state and errors', () => {
        const pipeline = {} as PipelineState;
        for (const api of [API.VULKAN, API.GLES3]) {
            const { device, cmd, before, after } = batchFixture(api);
            const ctx = createComputeContext(device, before, after);
            expect(ctx.barriers).toEqual({ before, after });
            const res = submitComputeBatch(device, ctx, () => {
                ctx.bindPipeline(pipeline);
                ctx.bindPipeline(pipeline, pipeline);
            });
            expect(res).toBeUndefined();
            expect(cmd.bindPipelineState).toHaveBeenCalledTimes(1);
            expect(device.flushCommands).toHaveBeenCalledWith([cmd]);
            expect(device.queue.submit).toHaveBeenCalledWith([cmd]);
        }

        const vk = batchFixture(API.VULKAN);
        const vkCtx = createComputeContext(vk.device, vk.before, vk.after);
        vk.cmd.begin.mockImplementationOnce(() => {
            throw new Error('begin');
        });
        expect(submitComputeBatch(vk.device, vkCtx, jest.fn())).toEqual({ error: new Error('begin'), submitted: false });
        expect(vk.cmd.end).not.toHaveBeenCalled();
        expect(vk.cmd.destroy).toHaveBeenCalledTimes(1);
        const fail = submitComputeBatch(vk.device, vkCtx, () => {
            throw new Error('record');
        });
        expect(fail).toEqual({ error: new Error('record'), submitted: false });
        expect(vk.cmd.end).toHaveBeenCalledTimes(1);
        expect(vk.cmd.destroy).toHaveBeenCalledTimes(2);
        expect(submitComputeBatch(vk.device, vkCtx, jest.fn())).toBeUndefined();
        expect(vk.device.createCommandBuffer).toHaveBeenCalledTimes(3);

        const mtl = batchFixture(API.METAL);
        const mtlCtx = createComputeContext(mtl.device, mtl.before, mtl.after);
        expect(mtlCtx.barriers).toBeNull();
        expect(submitComputeBatch(mtl.device, mtlCtx, () => {
            mtlCtx.bindPipeline(pipeline);
            mtlCtx.bindPipeline(pipeline, pipeline);
            throw new Error('mtl-fail');
        })).toEqual({ error: new Error('mtl-fail'), submitted: false });
        expect([mtlCtx.cmd, mtl.cmd.bindPipelineState.mock.calls.length]).toEqual([mtl.cmd, 2]);
        expect(mtl.cmd.destroy).not.toHaveBeenCalled();
        expect(mtl.device.flushCommands).toHaveBeenCalledWith([mtl.cmd]);

        const wgpu = batchFixture(API.WEBGPU);
        const wgpuCtx = createComputeContext(wgpu.device, wgpu.before, wgpu.after);
        expect(submitComputeBatch(wgpu.device, wgpuCtx, jest.fn())).toBeUndefined();
        expect(wgpu.cmd.submitComputePass).toHaveBeenCalledTimes(1);
        wgpu.cmd.end.mockImplementationOnce(() => {
            throw new Error('end');
        });
        expect(submitComputeBatch(wgpu.device, wgpuCtx, jest.fn())).toEqual({ error: new Error('end'), submitted: true });
        expect(wgpuCtx.cmd).toBeNull();
    });
});
