import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { RenderData } from '../../cocos/2d/renderer/render-data';
import { Color } from '../../cocos/core';
import * as debug from '../../cocos/core/platform/debug';
import { simple } from '../../cocos/spine/assembler/simple';
import type { Skeleton } from '../../cocos/spine/skeleton';
import type { AnimationFrame } from '../../cocos/spine/skeleton-cache';
import { director } from '../../exports/base';

type CachedModel = AnimationFrame['model'];

// 模拟缓存帧输入，使用引擎实际的组装器和顶点缓冲分配器。
function createCachedSkeleton (): { comp: Skeleton; data: RenderData; draw: (next: CachedModel) => void } {
    let frame: CachedModel;
    const skeleton = {
        _skeleton: {},
        skeletonData: { isValid: true },
        node: { active: true, _uiProps: { opacity: 1 } },
        color: Color.WHITE,
        drawList: { reset (): void {} },
        isAnimationCached: (): boolean => true,
        updateRenderData: (): CachedModel => frame,
        _updateColor (): void {},
        syncAttachedNode (): void {},
        renderData: null as RenderData | null,
    };
    const comp = skeleton as unknown as Skeleton;
    const data = simple.createData(comp);
    skeleton.renderData = data;
    return {
        comp,
        data,
        draw (next: CachedModel): void {
            frame = next;
            simple.updateRenderData(comp);
        },
    };
}

function makeFrame (vCount: number, iCount: number): CachedModel {
    const vData = new Uint8Array(vCount * 28);
    const iData = new Uint16Array(iCount);
    if (vCount) vData[vData.length - 1] = 123;
    if (iCount) iData[iCount - 1] = vCount - 1;
    return { vCount, iCount, vData, iData, meshes: [] };
}

beforeAll(() => {
    const root = director.root!;
    jest.spyOn(root, 'batcher2D', 'get').mockReturnValue(new Batcher2D(root));
});

afterAll(() => { jest.restoreAllMocks(); });

test('缓存动画在预留容量内交替切帧时复用缓冲，并始终使用当前帧的有效数量', () => {
    const { comp, data, draw } = createCachedSkeleton();
    const frames = [makeFrame(1000, 1500), makeFrame(1040, 1560)];
    draw(frames[0]);
    const { chunk, indices } = data;
    const view = comp._vBuffer;
    const bytes = new Uint8Array(chunk.vb.buffer, chunk.vb.byteOffset, chunk.vb.byteLength);
    for (let i = 0; i < 120; ++i) {
        const frame = frames[i % 2];
        if (i) draw(frame);
        expect(data.vertexCount).toBe(frame.vCount);
        expect(data.indexCount).toBe(frame.iCount);
        expect(data.chunk === chunk).toBe(true);
        expect(data.indices === indices).toBe(true);
        expect(comp._vBuffer === view).toBe(true);
        expect(data.indices![frame.iCount - 1]).toBe(chunk.vertexOffset + frame.vCount - 1);
        expect(bytes[frame.vData.length - 1]).toBe(123);
    }
    RenderData.remove(data);
});

test('缓冲块移动后，缓存动画重新绑定顶点视图，避免覆盖相邻动画', () => {
    const first = createCachedSkeleton();
    const other = createCachedSkeleton();
    const frame = makeFrame(100, 150);
    first.draw(frame);
    const previous = first.comp._vBuffer!;
    first.data.clear();
    other.draw(frame);
    expect(other.data.chunk.vb.byteOffset).toBe(previous.byteOffset);
    frame.vData[0] = 42;
    first.draw(frame);
    const current = first.comp._vBuffer!;
    expect(current.byteOffset).toBe(first.data.chunk.vb.byteOffset);
    expect(current.byteOffset).not.toBe(previous.byteOffset);
    expect(current[0]).toBe(42);
    expect(other.comp._vBuffer![0]).toBe(0);
    RenderData.remove(first.data);
    RenderData.remove(other.data);
});

test('仅索引超过预留量时扩容，空帧清零有效数量并保留缓冲', () => {
    const { data, draw } = createCachedSkeleton();
    draw(makeFrame(100, 150));
    const first = data.chunk;
    draw(makeFrame(100, 210));
    const grown = data.chunk;
    expect(grown === first).toBe(false);
    expect(grown.indexCount).toBeGreaterThanOrEqual(210);
    expect(data.indexCount).toBe(210);
    draw(makeFrame(0, 0));
    expect([data.vertexCount, data.indexCount]).toEqual([0, 0]);
    draw(makeFrame(100, 180));
    expect(data.chunk === grown).toBe(true);
    expect([data.vertexCount, data.indexCount]).toEqual([100, 180]);
    RenderData.remove(data);
});

test.each([0, 1])('顶点和索引在不同帧达到峰值时，扩容后不再反复分配（起始帧 %i）', (start) => {
    const { data, draw } = createCachedSkeleton();
    const frames = [makeFrame(1000, 1500), makeFrame(800, 2100)];
    const chunks = new Set<RenderData['chunk']>();
    for (let i = 0; i < 120; ++i) {
        const frame = frames[(start + i) % 2];
        draw(frame);
        chunks.add(data.chunk);
        expect(data.vertexCount).toBe(frame.vCount);
        expect(data.indexCount).toBe(frame.iCount);
        expect(data.indices![frame.iCount - 1]).toBe(data.chunk.vertexOffset + frame.vCount - 1);
    }
    expect(chunks.size).toBe(2);
    RenderData.remove(data);
});

test('预留容量受分配器上限约束，超限帧不影响后续合法帧', () => {
    const { data, draw } = createCachedSkeleton();
    const { maxVertexCount, maxIndexCount } = data.accessor;
    const frame = makeFrame(maxVertexCount, maxIndexCount - 1);
    draw(frame);
    expect([data.vertexCount, data.indexCount]).toEqual([frame.vCount, frame.iCount]);
    const chunk = data.chunk;
    const report = jest.spyOn(debug, 'errorID').mockImplementation(() => {});
    for (const invalid of [makeFrame(maxVertexCount + 1, 3), makeFrame(4, maxIndexCount + 1)]) {
        draw(invalid);
        expect(report).toHaveBeenLastCalledWith(9004, invalid.vData.byteLength);
        expect([data.vertexCount, data.indexCount]).toEqual([0, 0]);
        draw(frame);
        expect(data.chunk === chunk).toBe(true);
        expect([data.vertexCount, data.indexCount]).toEqual([frame.vCount, frame.iCount]);
    }
    report.mockRestore();
    RenderData.remove(data);
});

test('在空帧销毁缓存动画时，保留的顶点缓冲能被下一个动画复用', () => {
    const first = createCachedSkeleton();
    const frame = makeFrame(first.data.accessor.maxVertexCount, 3);
    first.draw(frame);
    const buffer = first.data.chunk.meshBuffer;
    first.draw(makeFrame(0, 0));
    RenderData.remove(first.data);

    const next = createCachedSkeleton();
    next.draw(frame);
    expect(next.data.chunk.meshBuffer === buffer).toBe(true);
    RenderData.remove(next.data);
});
