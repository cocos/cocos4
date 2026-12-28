import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import type { NativeRenderDrawInfo } from '../../cocos/2d/renderer/native-2d';
import { RenderData } from '../../cocos/2d/renderer/render-data';
import { AttrUInt32ArrayView, RenderDrawInfo } from '../../cocos/2d/renderer/render-draw-info';
import { director } from '../../exports/base';
import { mockEnv } from '../utils/mock-cc-env';

const batcher = new Batcher2D(director.root!);

beforeEach(() => {
    jest.spyOn(director.root!, 'batcher2D', 'get').mockReturnValue(batcher);
});

afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => batcher.destroy());

test('销毁未分配的渲染数据后重复清理也不申请空缓冲块', () => {
    const data = RenderData.add();
    const allocate = jest.spyOn(data.accessor, 'allocateChunk');
    RenderData.remove(data);
    data.clear();
    expect(allocate).not.toHaveBeenCalled();
    expect(data.chunk).toBeNull();
});

test('有效数量清零后销毁只归还一次预留空间，后续分配可以复用整块缓冲', () => {
    const data = RenderData.add();
    const { accessor } = data;
    data.resize(accessor.maxVertexCount, 6);
    const { meshBuffer } = data.chunk;
    data.updateSize(0, 0);
    const allocate = jest.spyOn(accessor, 'allocateChunk');
    const recycle = jest.spyOn(accessor, 'recycleChunk');
    RenderData.remove(data);
    RenderData.remove(data);
    expect(allocate).not.toHaveBeenCalled();
    expect(recycle).toHaveBeenCalledTimes(1);
    expect(data.chunk).toBeNull();
    expect(data.accessor).toBeNull();

    const next = RenderData.add();
    next.resize(accessor.maxVertexCount, 6);
    expect(next.chunk.meshBuffer).toBe(meshBuffer);
    RenderData.remove(next);
});

test('原生重置保留可用的空缓冲块，销毁时清零共享计数且不重新绑定缓冲', () => {
    const data = RenderData.add();
    const { accessor } = data;
    const env = mockEnv('JSB', true);
    try {
        accessor.getMeshBuffer(0).initSharedBuffer();
        const attrs = new ArrayBuffer(28);
        const counts = new Uint32Array(attrs, 8);
        const drawInfo = new RenderDrawInfo({
            getAttrSharedBufferForJS: () => attrs,
            changeMeshBuffer: jest.fn(),
            setRender2dBufferToNative: jest.fn(),
        } as unknown as NativeRenderDrawInfo);
        Object.assign(data, { _renderDrawInfo: drawInfo });
        data.resize(4, 6);
        data.clear();
        expect(data.chunk.ib).toHaveLength(0);
        expect(data.accessor).toBe(accessor);
        expect(data.renderDrawInfo).toBe(drawInfo);

        data.dataLength = 4;
        data.indices = new Uint16Array(6);
        data.resize(4, 6);
        expect(counts[AttrUInt32ArrayView.VBCount]).toBe(4);
        expect(counts[AttrUInt32ArrayView.IBCount]).toBe(6);
        const allocate = jest.spyOn(accessor, 'allocateChunk');
        const bindVB = jest.spyOn(drawInfo, 'setVB');
        const bindIB = jest.spyOn(drawInfo, 'setIB');
        const updateHash = jest.spyOn(data, 'updateHash');
        RenderData.remove(data);
        expect(allocate).not.toHaveBeenCalled();
        expect(bindVB).not.toHaveBeenCalled();
        expect(bindIB).not.toHaveBeenCalled();
        expect(updateHash).not.toHaveBeenCalled();
        expect(counts[AttrUInt32ArrayView.VBCount]).toBe(0);
        expect(counts[AttrUInt32ArrayView.IBCount]).toBe(0);
        expect([data.vertexCount, data.indexCount, data.dataLength, data.dataHash]).toEqual([0, 0, 0, 0]);
        expect(data.indices).toBeNull();
        expect(data.chunk).toBeNull();
        expect(data.renderDrawInfo).toBeNull();
        expect(data.isValid()).toBe(false);
    } finally {
        env.restore();
    }
});
