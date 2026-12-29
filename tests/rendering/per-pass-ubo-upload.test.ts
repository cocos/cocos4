import { cclegacy, Color as CoreColor, Mat4, Quat, Vec2, Vec4 } from '../../cocos/core';
import {
    Buffer,
    BufferInfo,
    BufferUsageBit,
    BufferViewInfo,
    Color,
    DescriptorType,
    Format,
    Framebuffer,
    LoadOp,
    MemoryUsageBit,
    Rect,
    SampleCount,
    ShaderStageFlagBit,
    StoreOp,
    Texture,
    TextureType,
    Type,
    Uniform,
    UniformBlock,
} from '../../cocos/gfx';
import type { Camera } from '../../cocos/render-scene/scene/camera';
import { updateGlobalDescBinding } from '../../cocos/rendering/custom/define';
import { Executor } from '../../cocos/rendering/custom/executor';
import { RenderData } from '../../cocos/rendering/custom/render-graph';
import {
    DescriptorBlockData,
    DescriptorData,
    DescriptorSetData,
    DescriptorSetLayoutData,
    DescriptorTypeOrder,
    LayoutGraphData,
    LayoutGraphDataValue,
    PipelineLayoutData,
    RenderPhaseData,
    RenderStageData,
} from '../../cocos/rendering/custom/layout-graph';
import { QueueHint, ResourceFlags, ResourceResidency, UpdateFrequency } from '../../cocos/rendering/custom/types';
import { WebPipeline } from '../../cocos/rendering/custom/web-pipeline';
import { WebSetter } from '../../cocos/rendering/custom/web-pipeline-types';
import { mockEnv } from '../utils/mock-cc-env';

interface TrackedUBOStats {
    liveBytes: number;
    bufferWords: Map<Buffer, Uint32Array>;
    restore: () => void;
}

function trackUniformBuffers (): TrackedUBOStats {
    const device = cclegacy.director.root.device;
    const origCreateBuffer = device.createBuffer.bind(device);
    const bufferSizes = new Map<Buffer, number>();
    const bufferWords = new Map<Buffer, Uint32Array>();
    const stats: TrackedUBOStats = {
        liveBytes: 0,
        bufferWords,
        restore: (): void => {},
    };

    const spy = jest.spyOn(device, 'createBuffer').mockImplementation((info: BufferInfo | BufferViewInfo): Buffer => {
        const buf = origCreateBuffer(info as any);
        if (!('buffer' in info) && (info.usage & BufferUsageBit.UNIFORM)) {
            const byteSize = info.size;
            bufferSizes.set(buf, byteSize);
            bufferWords.set(buf, new Uint32Array(byteSize / 4));
            stats.liveBytes += byteSize;

            const origUpdate = buf.update.bind(buf);
            jest.spyOn(buf, 'update').mockImplementation((data: BufferSource, size?: number): void => {
                const view = ArrayBuffer.isView(data)
                    ? new Uint8Array(data.buffer, data.byteOffset, size ?? data.byteLength)
                    : new Uint8Array(data, 0, size ?? data.byteLength);
                const dst = new Uint8Array(bufferWords.get(buf)!.buffer);
                dst.set(view.subarray(0, dst.byteLength));
                origUpdate(data, size);
            });

            const origDestroy = buf.destroy.bind(buf);
            jest.spyOn(buf, 'destroy').mockImplementation((): void => {
                const trackedSize = bufferSizes.get(buf);
                if (trackedSize !== undefined) {
                    stats.liveBytes -= trackedSize;
                    bufferSizes.delete(buf);
                    bufferWords.delete(buf);
                }
                origDestroy();
            });
        }
        return buf;
    });

    stats.restore = (): void => {
        spy.mockRestore();
    };
    return stats;
}

function addStageWithUBOs (
    lg: LayoutGraphData,
    stageName: string,
    blocks: Array<{ blockId: number; binding: number; blockName: string; members: Uniform[] }>,
): number {
    const stageLayout = new PipelineLayoutData();
    const layoutData = new DescriptorSetLayoutData();
    const descBlock = new DescriptorBlockData(
        DescriptorTypeOrder.UNIFORM_BUFFER,
        ShaderStageFlagBit.ALL,
        blocks.length,
    );
    descBlock.offset = 0;
    for (const b of blocks) {
        descBlock.descriptors.push(new DescriptorData(b.blockId, Type.UNKNOWN, 1));
        layoutData.uniformBlocks.set(b.blockId, new UniformBlock(UpdateFrequency.PER_PASS, b.binding, b.blockName, b.members, 1));
        layoutData.bindingMap.set(b.blockId, b.binding);
    }
    layoutData.descriptorBlocks.push(descBlock);

    const setData = new DescriptorSetData(layoutData);
    stageLayout.getSets().set(UpdateFrequency.PER_PASS, setData);

    const stageId = lg.addVertex<LayoutGraphDataValue.RenderStage>(
        LayoutGraphDataValue.RenderStage,
        new RenderStageData(),
        stageName,
        UpdateFrequency.PER_PASS,
        stageLayout,
    );
    lg.addVertex<LayoutGraphDataValue.RenderPhase>(
        LayoutGraphDataValue.RenderPhase,
        new RenderPhaseData(),
        'default',
        UpdateFrequency.PER_PHASE,
        new PipelineLayoutData(),
        stageId,
    );
    return stageId;
}

function createUBOTestPipeline (twoVec4 = false, includeGlobalInCustomStages = true, suffix = ''): {
    ppl: WebPipeline;
    stageA: string;
    stageB: string;
    cleanup: () => void;
    getBoundBuffer: (layoutName: string, binding?: number) => Buffer;
} {
    const lg = new LayoutGraphData();
    const constantNames = ['cc_time', 'cc_screenSize', 'cc_nativeSize', 'cc_debug_view_mode', 'bugParam', 'bugExtra'];
    constantNames.forEach((name, idx) => {
        lg.constantIndex.set(name, idx);
    });
    const blockNames = ['CCGlobal', 'BugUBO'];
    blockNames.forEach((name, idx) => {
        lg.attributeIndex.set(name, idx);
    });

    const globalMembers = [
        new Uniform('cc_time', Type.FLOAT4, 1),
        new Uniform('cc_screenSize', Type.FLOAT4, 1),
        new Uniform('cc_nativeSize', Type.FLOAT4, 1),
        new Uniform('cc_debug_view_mode', Type.FLOAT4, 1),
    ];
    const bugMembers = twoVec4
        ? [new Uniform('bugParam', Type.FLOAT4, 1), new Uniform('bugExtra', Type.FLOAT4, 1)]
        : [new Uniform('bugParam', Type.FLOAT4, 1)];

    const bugBinding = includeGlobalInCustomStages ? 1 : 0;
    const customBlocks = includeGlobalInCustomStages
        ? [
            { blockId: 0, binding: 0, blockName: 'CCGlobal', members: globalMembers },
            { blockId: 1, binding: bugBinding, blockName: 'BugUBO', members: bugMembers },
        ]
        : [
            { blockId: 1, binding: bugBinding, blockName: 'BugUBO', members: bugMembers },
        ];

    const stageA = `ubo-bug-a${suffix}`;
    const stageB = `ubo-bug-b${suffix}`;

    const defaultStage = addStageWithUBOs(lg, 'default', [
        { blockId: 0, binding: 0, blockName: 'CCGlobal', members: globalMembers },
    ]);
    addStageWithUBOs(lg, stageA, customBlocks);
    addStageWithUBOs(lg, stageB, customBlocks);

    const ppl = new WebPipeline(lg);
    jest.spyOn(ppl as any, '_compileMaterial').mockImplementation(() => {});
    ppl.activate(null!);
    // Ensure EmptyDescriptorSetLayout has descriptorType / bindingIndices populated like WebGL2DescriptorSetLayout
    for (const v of lg.v()) {
        const set = lg.getLayout(v).getSet(UpdateFrequency.PER_PASS);
        if (set?.descriptorSetLayout) {
            const dsl = set.descriptorSetLayout;
            for (let i = 0; i < dsl.bindings.length; ++i) {
                dsl.bindings[i].descriptorType = DescriptorType.UNIFORM_BUFFER;
                const b = dsl.bindings[i].binding;
                dsl.bindingIndices[b] = i;
                dsl.descriptorIndices[b] = i;
            }
        }
    }
    (ppl as any)._width = 64;
    (ppl as any)._height = 64;

    const prevPipeline = cclegacy.director.root.pipeline;
    const prevRendering = cclegacy.rendering;
    cclegacy.director.root._pipeline = ppl;
    cclegacy.rendering = {
        getPassID: (name?: string): number => lg.locateChild(lg.N, name || 'default'),
        getPhaseID: (): number => defaultStage + 1,
    };

    ppl.addRenderTarget('Temp0', Format.RGBA8, 64, 64, ResourceResidency.PERSISTENT);
    ppl.addRenderTarget('Color0', Format.RGBA8, 64, 64, ResourceResidency.PERSISTENT);

    return {
        ppl,
        stageA,
        stageB,
        getBoundBuffer: (layoutName: string, binding = bugBinding): Buffer => {
            const stageId = lg.locateChild(lg.N, layoutName);
            const set = lg.getLayout(stageId).getSet(UpdateFrequency.PER_PASS)!;
            return set.descriptorSet!.getBuffer(binding);
        },
        cleanup: (): void => {
            cclegacy.director.root._pipeline = prevPipeline;
            cclegacy.rendering = prevRendering;
        },
    };
}

/**
 * Runs `fn` and counts Map.prototype.clear() calls, split by whether the map was already empty.
 * Only `empty` reflects the optimization under test; `nonEmpty` is reported for completeness.
 */
function recordMapClears (fn: () => void): { empty: number; nonEmpty: number } {
    const originalClear = Map.prototype.clear;
    const result = { empty: 0, nonEmpty: 0 };
    const spy = jest.spyOn(Map.prototype, 'clear').mockImplementation(function (this: Map<unknown, unknown>): void {
        if (this.size === 0) {
            ++result.empty;
        } else {
            ++result.nonEmpty;
        }
        originalClear.call(this);
    });
    try {
        fn();
    } finally {
        spy.mockRestore();
    }
    return result;
}

function createUniformBuffer (ppl: WebPipeline): Buffer {
    return ppl.device.createBuffer(new BufferInfo(
        BufferUsageBit.UNIFORM | BufferUsageBit.TRANSFER_DST,
        MemoryUsageBit.HOST | MemoryUsageBit.DEVICE,
        16,
        16,
    ));
}

describe('Custom pipeline per-pass UBO upload', () => {
    test('uploads identical uniform values to both passes across 16 alternating frames after default layout warmup', () => {
        const tracker = trackUniformBuffers();
        const { ppl, stageA, stageB, cleanup, getBoundBuffer } = createUBOTestPipeline(false, true, '-1');
        const dummyCam = { viewport: new Rect(0, 0, 1, 1) } as any;
        const executor = new Executor(ppl, ppl.device, ppl.resourceGraph, ppl.layoutGraph, 64, 64);

        try {
            // Warm-up default layout frame
            ppl.beginSetup();
            const warmPass = ppl.addRenderPass(64, 64, 'default');
            warmPass.addRenderTarget('Color0', LoadOp.CLEAR, StoreOp.STORE, new Color(0, 0, 0, 1));
            warmPass.addQueue(QueueHint.NONE).addDraw3D(dummyCam, []);
            ppl.endSetup();
            ppl.compile();
            executor.execute(ppl.renderGraph!);
            ppl.endFrame();

            const val = new Vec4();
            for (let frame = 0; frame < 16; ++frame) {
                const input = frame & 1;
                val.set(input, 0, 0, 0);

                ppl.beginSetup();
                const passA = ppl.addRenderPass(64, 64, stageA);
                passA.addRenderTarget('Temp0', LoadOp.DISCARD, StoreOp.STORE);
                passA.setVec4('bugParam', val);
                passA.addQueue(QueueHint.NONE).addDraw3D(dummyCam, []);

                const passB = ppl.addRenderPass(64, 64, stageB);
                passB.addRenderTarget('Color0', LoadOp.DISCARD, StoreOp.STORE);
                passB.setVec4('bugParam', val);
                passB.addQueue(QueueHint.NONE).addDraw3D(dummyCam, []);
                ppl.endSetup();
                ppl.compile();

                executor.execute(ppl.renderGraph!);

                const wordsA = tracker.bufferWords.get(getBoundBuffer(stageA))!;
                const wordsB = tracker.bufferWords.get(getBoundBuffer(stageB))!;
                const expectedWord = input === 1 ? 0x3f800000 : 0x00000000;
                expect(wordsA[0]).toBe(expectedWord);
                expect(wordsB[0]).toBe(expectedWord);
                ppl.endFrame();
            }
        } finally {
            executor.release();
            ppl.destroy();
            cleanup();
            tracker.restore();
        }
    });

    test('preserves IEEE-754 negative zero sign bit (0x80000000 vs 0x00000000) across alternating frames', () => {
        const tracker = trackUniformBuffers();
        const { ppl, stageA, stageB, cleanup, getBoundBuffer } = createUBOTestPipeline(false, true, '-2');
        const dummyCam = { viewport: new Rect(0, 0, 1, 1) } as any;
        const executor = new Executor(ppl, ppl.device, ppl.resourceGraph, ppl.layoutGraph, 64, 64);

        try {
            const valA = new Vec4(1, 0, 0, 0);
            const valB = new Vec4(0, 0, 0, 0);
            const observedWordsB: number[] = [];

            for (let frame = 0; frame < 8; ++frame) {
                valB.x = (frame & 1) === 0 ? +0 : -0;

                ppl.beginSetup();
                const passA = ppl.addRenderPass(64, 64, stageA);
                passA.addRenderTarget('Temp0', LoadOp.DISCARD, StoreOp.STORE);
                passA.setVec4('bugParam', valA);
                passA.addQueue(QueueHint.NONE).addDraw3D(dummyCam, []);

                const passB = ppl.addRenderPass(64, 64, stageB);
                passB.addRenderTarget('Color0', LoadOp.DISCARD, StoreOp.STORE);
                passB.setVec4('bugParam', valB);
                passB.addQueue(QueueHint.NONE).addDraw3D(dummyCam, []);
                ppl.endSetup();
                ppl.compile();

                executor.execute(ppl.renderGraph!);
                const wordsB = tracker.bufferWords.get(getBoundBuffer(stageB))!;
                observedWordsB.push(wordsB[0]);
                ppl.endFrame();
            }

            expect(observedWordsB).toEqual([
                0x00000000,
                0x80000000,
                0x00000000,
                0x80000000,
                0x00000000,
                0x80000000,
                0x00000000,
                0x80000000,
            ]);
        } finally {
            executor.release();
            ppl.destroy();
            cleanup();
            tracker.restore();
        }
    });

    test('allows queue.setBuffer to override parent pass UBO binding across frames', () => {
        const tracker = trackUniformBuffers();
        const { ppl, stageA, cleanup, getBoundBuffer } = createUBOTestPipeline(false, true, '-3');
        const dummyCam = { viewport: new Rect(0, 0, 1, 1) } as any;
        const executor = new Executor(ppl, ppl.device, ppl.resourceGraph, ppl.layoutGraph, 64, 64);

        const extBuffer = ppl.device.createBuffer(new BufferInfo(
            BufferUsageBit.UNIFORM | BufferUsageBit.TRANSFER_DST,
            MemoryUsageBit.HOST | MemoryUsageBit.DEVICE,
            16,
            16,
        ));
        extBuffer.update(new Float32Array([1.0, 0.5, 0.0, 0.0]));

        try {
            for (let frame = 0; frame < 4; ++frame) {
                ppl.beginSetup();
                const pass = ppl.addRenderPass(64, 64, stageA);
                pass.addRenderTarget('Color0', LoadOp.CLEAR, StoreOp.STORE);
                if (frame >= 1) {
                    pass.setVec4('bugParam', new Vec4(0, 0, 0, 0));
                }
                const queue = pass.addQueue(QueueHint.NONE);
                queue.setBuffer('BugUBO', extBuffer);
                queue.addDraw3D(dummyCam, []);
                ppl.endSetup();
                ppl.compile();

                executor.execute(ppl.renderGraph!);
                const bound = getBoundBuffer(stageA);
                expect(bound).toBe(extBuffer);
                const words = tracker.bufferWords.get(bound)!;
                expect(words[0]).toBe(0x3f800000); // 1.0
                expect(words[1]).toBe(0x3f000000); // 0.5
                ppl.endFrame();
            }
        } finally {
            executor.release();
            ppl.destroy();
            expect(tracker.bufferWords.has(extBuffer)).toBe(true);
            extBuffer.destroy();
            cleanup();
            tracker.restore();
        }
    });

    test('isolates partial UBO member updates across layouts while preserving pass-to-queue inheritance', () => {
        const tracker = trackUniformBuffers();
        const { ppl, stageA, stageB, cleanup, getBoundBuffer } = createUBOTestPipeline(true, true, '-5');
        const dummyCam = { viewport: new Rect(0, 0, 1, 1) } as any;
        const executor = new Executor(ppl, ppl.device, ppl.resourceGraph, ppl.layoutGraph, 64, 64);

        try {
            for (let frame = 0; frame < 4; ++frame) {
                ppl.beginSetup();
                // Pass A (stageA): only sets bugParam (fieldX = 0); bugExtra (fieldY) must stay 0 across all frames
                const passA = ppl.addRenderPass(64, 64, stageA);
                passA.addRenderTarget('Temp0', LoadOp.DISCARD, StoreOp.STORE);
                passA.setVec4('bugParam', new Vec4(0, 0, 0, 0));
                passA.addQueue(QueueHint.NONE).addDraw3D(dummyCam, []);

                // Pass B (stageB): pass sets bugParam = 0.5, queue sets bugExtra = 1.0 (inherits bugParam = 0.5)
                const passB = ppl.addRenderPass(64, 64, stageB);
                passB.addRenderTarget('Color0', LoadOp.DISCARD, StoreOp.STORE);
                passB.setVec4('bugParam', new Vec4(0.5, 0, 0, 0));
                const queueB = passB.addQueue(QueueHint.NONE);
                queueB.setVec4('bugExtra', new Vec4(1.0, 0, 0, 0));
                queueB.addDraw3D(dummyCam, []);
                ppl.endSetup();
                ppl.compile();

                executor.execute(ppl.renderGraph!);

                const wordsA = tracker.bufferWords.get(getBoundBuffer(stageA))!;
                const wordsB = tracker.bufferWords.get(getBoundBuffer(stageB))!;
                // Pass A: bugParam.x = 0, bugExtra.x = 0 (not polluted by Pass B's bugExtra = 1.0)
                expect(wordsA[0]).toBe(0x00000000);
                expect(wordsA[4]).toBe(0x00000000);
                // Pass B: queue inherited bugParam.x = 0.5 (0x3f000000) and applied bugExtra.x = 1.0 (0x3f800000)
                expect(wordsB[0]).toBe(0x3f000000);
                expect(wordsB[4]).toBe(0x3f800000);
                ppl.endFrame();
            }
        } finally {
            executor.release();
            ppl.destroy();
            cleanup();
            tracker.restore();
        }
    });

    test('reuses bound GPU buffer across 128 queues writing identical 32-byte UBO and frees buffers on pipeline.destroy()', () => {
        const tracker = trackUniformBuffers();
        const { ppl, stageA, cleanup } = createUBOTestPipeline(true, false, '-4');
        const dummyCam = { viewport: new Rect(0, 0, 1, 1) } as any;
        const executor = new Executor(ppl, ppl.device, ppl.resourceGraph, ppl.layoutGraph, 64, 64);
        const baselineBytes = tracker.liveBytes;

        const runFrameWithQueues = (queueCount: number, distinctPerQueue = false): void => {
            ppl.beginSetup();
            const pass = ppl.addRenderPass(64, 64, stageA);
            pass.addRenderTarget('Color0', LoadOp.CLEAR, StoreOp.STORE);
            for (let i = 0; i < queueCount; ++i) {
                const q = pass.addQueue(QueueHint.NONE);
                q.setVec4('bugParam', new Vec4(distinctPerQueue ? i : 1, 2, 3, 4));
                q.setVec4('bugExtra', new Vec4(5, 6, 7, 8));
                q.addDraw3D(dummyCam, []);
            }
            ppl.endSetup();
            ppl.compile();
            executor.execute(ppl.renderGraph!);
            ppl.endFrame();
        };

        try {
            // 1 queue writing 32-byte UBO -> 1 DescBuffManager = 2 * 32 = 64 bytes
            runFrameWithQueues(1, false);
            expect(tracker.liveBytes - baselineBytes).toBe(64);

            // 128 queues writing the SAME 32-byte UBO -> 0 extra bytes (NOT +8128 bytes)
            runFrameWithQueues(128, false);
            expect(tracker.liveBytes - baselineBytes).toBe(64);

            // Recover to 1 queue -> still 64 bytes
            runFrameWithQueues(1, false);
            expect(tracker.liveBytes - baselineBytes).toBe(64);

            // Even if 128 temporary queues write DISTINCT 32-byte UBOs, pipeline.destroy() frees all buffers
            runFrameWithQueues(128, true);
            expect(tracker.liveBytes - baselineBytes).toBe(64 + 8128);

            // Destroying pipeline frees all UBO GPU buffers
            ppl.destroy();
            expect(tracker.liveBytes - baselineBytes).toBe(0);
        } finally {
            cleanup();
            tracker.restore();
        }
    });

    test('ignores an all-empty RenderData without iterating or clearing any map', () => {
        const { stageA, getBoundBuffer, cleanup } = createUBOTestPipeline(false, false, '-all-empty');
        const data = new RenderData();
        const iterSpies = [data.constants, data.textures, data.samplers, data.buffers]
            .map((map) => jest.spyOn(map, Symbol.iterator));
        try {
            const boundBefore = getBoundBuffer(stageA);
            const clears = recordMapClears(() => updateGlobalDescBinding(data, 0, stageA));

            expect(clears).toEqual({ empty: 0, nonEmpty: 0 });
            for (const spy of iterSpies) expect(spy).not.toHaveBeenCalled();
            expect(getBoundBuffer(stageA)).toBe(boundBefore);
        } finally {
            for (const spy of iterSpies) spy.mockRestore();
            cleanup();
        }
    });

    test('binds the non-empty map and skips the empty ones', () => {
        const { ppl, stageA, getBoundBuffer, cleanup } = createUBOTestPipeline(false, false, '-partial');
        const extBuffer = createUniformBuffer(ppl);
        const data = new RenderData();
        data.buffers.set(1, extBuffer);
        const iterSpies = [data.constants, data.textures, data.samplers]
            .map((map) => jest.spyOn(map, Symbol.iterator));
        try {
            const clears = recordMapClears(() => updateGlobalDescBinding(data, 0, stageA));

            expect(getBoundBuffer(stageA)).toBe(extBuffer);
            expect(clears.empty).toBe(0);
            for (const spy of iterSpies) expect(spy).not.toHaveBeenCalled();
        } finally {
            for (const spy of iterSpies) spy.mockRestore();
            extBuffer.destroy();
            cleanup();
        }
    });

    test('does not carry pending UBO blocks from one call into the next', () => {
        const { ppl, stageA, stageB, getBoundBuffer, cleanup } = createUBOTestPipeline(false, false, '-pending');
        const extBuffer = createUniformBuffer(ppl);
        const constData = new RenderData();
        constData.constants.set(4, [1, 2, 3, 4]); // bugParam
        const bufferOnly = new RenderData();
        bufferOnly.buffers.set(1, extBuffer);
        try {
            updateGlobalDescBinding(constData, 10, stageA);
            const stageAUBO = getBoundBuffer(stageA);
            expect(stageAUBO).toBeTruthy();
            expect(stageAUBO).not.toBe(extBuffer);

            // stageA's pending block must not be uploaded into stageB
            updateGlobalDescBinding(bufferOnly, 11, stageB);
            expect(getBoundBuffer(stageB)).toBe(extBuffer);
            expect(getBoundBuffer(stageA)).toBe(stageAUBO);
        } finally {
            extBuffer.destroy();
            cleanup();
        }
    });

    test('a new pipeline is not affected by pending UBO blocks from a destroyed one', () => {
        const first = createUBOTestPipeline(false, false, '-destroy-1');
        const constData = new RenderData();
        constData.constants.set(4, [1, 2, 3, 4]);
        updateGlobalDescBinding(constData, 0, first.stageA);
        first.ppl.destroy();
        first.cleanup();

        const second = createUBOTestPipeline(false, false, '-destroy-2');
        const extBuffer = createUniformBuffer(second.ppl);
        const bufferOnly = new RenderData();
        bufferOnly.buffers.set(1, extBuffer);
        try {
            // The destroyed pipeline's pending block must not be bound into the new pipeline.
            updateGlobalDescBinding(bufferOnly, 0, second.stageA);
            expect(second.getBoundBuffer(second.stageA)).toBe(extBuffer);
        } finally {
            extBuffer.destroy();
            second.ppl.destroy();
            second.cleanup();
        }
    });
});

test('release pipeline reuses live managed attachments and rebuilds them after eviction or descriptor changes', () => {
    const { ppl, cleanup } = createUBOTestPipeline();
    const executor = new Executor(ppl, ppl.device, ppl.resourceGraph, ppl.layoutGraph, 64, 64);
    const begin = jest.spyOn(ppl.device.commandBuffer, 'beginRenderPass');
    const debug = mockEnv('DEBUG', false);
    const draw = (managed = true, width = 64): Framebuffer => {
        begin.mockClear();
        ppl.beginSetup();
        const pass = ppl.addRenderPass(width, 64, 'default');
        pass.addRenderTarget(managed ? 'ManagedColor' : 'Color0');
        if (managed) pass.addDepthStencil('ManagedDepth');
        pass.addQueue(QueueHint.NONE).addDraw3D({ viewport: new Rect(0, 0, 1, 1) } as unknown as Camera, []);
        ppl.endSetup();
        executor.execute(ppl.renderGraph!);
        ppl.endFrame();

        expect(begin).toHaveBeenCalledTimes(1);
        const framebuffer = begin.mock.calls[0][1];
        if (managed) {
            for (const texture of [framebuffer.colorTextures[0]!, framebuffer.depthStencilTexture!]) {
                // EmptyTexture always returns zero, which would force a rebuild even for a live attachment.
                if (!jest.isMockFunction(texture.destroy)) {
                    const destroy = jest.spyOn(texture, 'destroy');
                    jest.spyOn(texture, 'getTextureHandle').mockImplementation(() => (destroy.mock.calls.length ? 0 : 1));
                }
            }
        }
        return framebuffer;
    };

    try {
        ppl.addRenderTarget('ManagedColor', Format.RGBA8, 64, 64, ResourceResidency.MANAGED);
        ppl.addDepthStencil('ManagedDepth', Format.DEPTH_STENCIL, 64, 64, ResourceResidency.MANAGED);
        const first = draw();
        const color = first.colorTextures[0]!;
        const depth = first.depthStencilTexture!;
        const second = draw();
        expect(color.destroy).not.toHaveBeenCalled();
        expect(depth.destroy).not.toHaveBeenCalled();
        expect(second).toBe(first);
        expect(second.colorTextures[0]).toBe(color);
        expect(second.depthStencilTexture).toBe(depth);

        // A failed completeness check must not pin an invalid framebuffer in the pass cache.
        const incomplete = jest.spyOn(second, 'isComplete', 'get').mockReturnValue(false);
        const repaired = draw();
        incomplete.mockRestore();
        expect(repaired).not.toBe(second);
        expect(repaired.colorTextures[0]).toBe(color);
        expect(repaired.depthStencilTexture).toBe(depth);
        expect(draw()).toBe(repaired);

        // A lost attachment with the same dimensions cannot be repaired by resize().
        jest.spyOn(color, 'getTextureHandle').mockReturnValue(0);
        const replaced = draw();
        expect(replaced).not.toBe(repaired);
        expect(replaced.colorTextures[0]).not.toBe(color);
        expect(replaced.depthStencilTexture).toBe(depth);
        expect(color.destroy).toHaveBeenCalledTimes(1);
        expect(draw()).toBe(replaced);

        draw(false);
        expect(color.destroy).toHaveBeenCalledTimes(1);
        expect(depth.destroy).toHaveBeenCalledTimes(1);
        const resumed = draw();
        expect(resumed.colorTextures[0]).not.toBe(color);
        expect(resumed.depthStencilTexture).not.toBe(depth);

        ppl.updateRenderTarget('ManagedColor', 32, 64);
        ppl.updateDepthStencil('ManagedDepth', 32, 64);
        const resized = draw(true, 32);
        expect(resized.colorTextures[0]!.width).toBe(32);
        expect(resized.depthStencilTexture!.width).toBe(32);

        ppl.updateRenderTarget('ManagedColor', 32, 64, Format.RGBA16F);
        const reformatted = draw(true, 32);
        expect(reformatted.colorTextures[0]!.format).toBe(Format.RGBA16F);
        expect(reformatted.renderPass.colorAttachments[0].format).toBe(Format.RGBA16F);
        expect(draw(true, 32)).toBe(reformatted);
    } finally {
        debug.restore();
        begin.mockRestore();
        executor.release();
        ppl.destroy();
        cleanup();
    }
});

test('release pipeline updates and clears the resolve target on a reused MSAA attachment', () => {
    const { ppl, cleanup } = createUBOTestPipeline();
    const executor = new Executor(ppl, ppl.device, ppl.resourceGraph, ppl.layoutGraph, 64, 64);
    const debug = mockEnv('DEBUG', false);
    const create = ppl.device.createTexture.bind(ppl.device);
    // Give each EmptyTexture a live handle and a distinct backend resolve slot.
    const textures = jest.spyOn(ppl.device, 'createTexture').mockImplementation((info) => Object.assign(create(info), {
        getTextureHandle: () => 1,
        gpuTexture: { resolveTex: null },
    }));
    interface ResolveSlot { resolveTex: unknown }
    const gpu = (name: string): ResolveSlot => {
        const texture = executor._context.deviceTextures.get(name)!.texture as Texture & { gpuTexture: ResolveSlot };
        return texture.gpuTexture;
    };
    const draw = (target?: string): ResolveSlot => {
        ppl.beginSetup();
        const pass = ppl.addMultisampleRenderPass(64, 64, SampleCount.X4, 0);
        pass.addRenderTarget('MSAA');
        if (target) pass.resolveRenderTarget('MSAA', target);
        pass.addQueue(QueueHint.NONE).addDraw3D({ viewport: new Rect(0, 0, 1, 1) } as unknown as Camera, []);
        ppl.endSetup();
        executor.execute(ppl.renderGraph!);
        ppl.endFrame();
        return gpu('MSAA');
    };
    try {
        const usage = ResourceFlags.COLOR_ATTACHMENT;
        ppl.addTexture('MSAA', TextureType.TEX2D, Format.RGBA8, 64, 64, 1, 1, 1, SampleCount.X4, usage, ResourceResidency.MANAGED);
        const source = draw('Temp0');
        expect(source.resolveTex).toBe(gpu('Temp0'));
        expect(draw('Color0')).toBe(source);
        expect(source.resolveTex).toBe(gpu('Color0'));
        expect(draw()).toBe(source);
        expect(source.resolveTex).toBeNull();
    } finally {
        textures.mockRestore();
        debug.restore();
        executor.release();
        ppl.destroy();
        cleanup();
    }
});

describe('WebSetter constant setters', () => {
    const NAMES = ['m', 'q', 'c', 'mc', 'v4', 'v2', 'f', 'unused'];
    const createLayoutGraph = (): LayoutGraphData => {
        const lg = new LayoutGraphData();
        NAMES.forEach((name, id) => lg.constantIndex.set(name, id));
        return lg;
    };
    const mat = new Mat4(2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 5, 6, 7, 1);
    const mathColor0 = new CoreColor(255, 0, 128, 255);
    const mathColor1 = new CoreColor(0, 255, 64, 128);

    const writeAll = (lg: LayoutGraphData, data: RenderData, idx: number): void => {
        WebSetter.setMat4(lg, data, 'm', idx === 0 ? Mat4.IDENTITY : mat, idx);
        WebSetter.setQuaternion(lg, data, 'q', idx === 0 ? new Quat(1, 2, 3, 4) : new Quat(5, 6, 7, 8), idx);
        WebSetter.setColor(lg, data, 'c', idx === 0 ? new Color(0.1, 0.2, 0.3, 0.4) : new Color(0.5, 0.6, 0.7, 0.8), idx);
        WebSetter.setMathColor(lg, data, 'mc', idx === 0 ? mathColor0 : mathColor1, idx);
        WebSetter.setVec4(lg, data, 'v4', idx === 0 ? new Vec4(1, 2, 3, 4) : new Vec4(5, 6, 7, 8), idx);
        WebSetter.setVec2(lg, data, 'v2', idx === 0 ? new Vec2(9, 10) : new Vec2(11, 12), idx);
        WebSetter.setFloat(lg, data, 'f', idx === 0 ? 42 : 43, idx);
    };

    test('write values at the given element offset', () => {
        const lg = createLayoutGraph();
        const data = new RenderData();
        writeAll(lg, data, 0);
        writeAll(lg, data, 1);

        const expectedMat = Mat4.toArray([], Mat4.IDENTITY);
        Mat4.toArray(expectedMat, mat, 16);
        const expectedMathColor = CoreColor.toArray([], mathColor0);
        CoreColor.toArray(expectedMathColor, mathColor1, 4);

        expect(data.constants.get(0)).toEqual(expectedMat);
        expect(data.constants.get(1)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(data.constants.get(2)).toEqual([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);
        expect(data.constants.get(3)).toEqual(expectedMathColor);
        expect(data.constants.get(4)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(data.constants.get(5)).toEqual([9, 10, 11, 12]);
        expect(data.constants.get(6)).toEqual([42, 43]);
    });

    test('reuse the stored array and insert each constant only once', () => {
        const lg = createLayoutGraph();
        const data = new RenderData();
        writeAll(lg, data, 0);
        const arrays = [0, 1, 2, 3, 4, 5, 6].map((id) => data.constants.get(id));

        const setSpy = jest.spyOn(data.constants, 'set');
        try {
            writeAll(lg, data, 1);
            expect(setSpy).not.toHaveBeenCalled();
            arrays.forEach((arr, id) => expect(data.constants.get(id)).toBe(arr));
        } finally {
            setSpy.mockRestore();
        }
    });

    test('instance setters write the same values as the static ones', () => {
        const lg = createLayoutGraph();
        const data = new RenderData();
        const setter = new WebSetter(data, lg);
        setter.setMat4('m', mat);
        setter.setQuaternion('q', new Quat(1, 2, 3, 4));
        setter.setColor('c', new Color(0.1, 0.2, 0.3, 0.4));
        setter.setMathColor('mc', mathColor0);
        setter.setVec4('v4', new Vec4(1, 2, 3, 4));
        setter.setVec2('v2', new Vec2(9, 10));
        setter.setFloat('f', 42);

        expect(data.constants.get(0)).toEqual(Mat4.toArray([], mat));
        expect(data.constants.get(1)).toEqual([1, 2, 3, 4]);
        expect(data.constants.get(2)).toEqual([0.1, 0.2, 0.3, 0.4]);
        expect(data.constants.get(3)).toEqual(CoreColor.toArray([], mathColor0));
        expect(data.constants.get(4)).toEqual([1, 2, 3, 4]);
        expect(data.constants.get(5)).toEqual([9, 10]);
        expect(data.constants.get(6)).toEqual([42]);
    });

    test('throw on an unknown constant name', () => {
        const lg = createLayoutGraph();
        const data = new RenderData();
        expect(() => WebSetter.setFloat(lg, data, 'missing', 1)).toThrow('Constant with name missing not found.');
        expect(data.constants.size).toBe(0);
    });

    test('getConstantInfo keeps its previous behavior', () => {
        const lg = createLayoutGraph();
        const data = new RenderData();
        WebSetter.setVec4(lg, data, 'v4', new Vec4(1, 2, 3, 4));

        // Missing entry: returns a fresh array without inserting it.
        expect(WebSetter.getConstantInfo(lg, data, 'unused')).toEqual({ constantID: 7, dataArr: [] });
        expect(data.constants.has(7)).toBe(false);

        // Existing entry: returns the stored array.
        const info = WebSetter.getConstantInfo(lg, data, 'v4');
        expect(info.constantID).toBe(4);
        expect(info.dataArr).toBe(data.constants.get(4));

        expect(() => WebSetter.getConstantInfo(lg, data, 'missing')).toThrow('Constant with name missing not found.');
    });
});
