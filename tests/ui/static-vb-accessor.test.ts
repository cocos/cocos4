import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { StaticVBAccessor } from '../../cocos/2d/renderer/static-vb-accessor';
import { vfmtPosUvColor } from '../../cocos/2d/renderer/vertex-format';
import { deviceManager } from '../../cocos/gfx';
import { director } from '../../exports/base';

const device = deviceManager.gfxDevice;
const batcher = new Batcher2D(director.root!);
let accessor: StaticVBAccessor;

beforeEach(() => {
    jest.spyOn(director.root!, 'batcher2D', 'get').mockReturnValue(batcher);
    accessor = new StaticVBAccessor(device, vfmtPosUvColor.slice(), 4096);
});

afterEach(() => {
    jest.restoreAllMocks();
    accessor.destroy();
});

afterAll(() => batcher.destroy());

test.each([4000, 4096])('分配 %i 个顶点后回收尾块，只上传保留的 400 个顶点', (count) => {
    const head = accessor.allocateChunk(400, 600)!;
    const tail = accessor.allocateChunk(count - 400, 0)!;
    const buffer = head.meshBuffer;
    const ia = buffer.requireFreeIA(device);
    const update = jest.spyOn(ia.vertexBuffers[0], 'update');
    buffer.setDirty();
    accessor.uploadBuffers();
    expect(update.mock.calls[0][0].byteLength).toBe(count * accessor.vertexFormatBytes);

    accessor.recycleChunk(tail);
    buffer.setDirty();
    accessor.uploadBuffers();
    expect(update.mock.calls[1][0].byteLength).toBe(head.vb.byteLength);
    expect(buffer.byteOffset).toBe(head.vb.byteLength);
});

test('回收独占整个缓冲区的块后，重新分配从零开始', () => {
    const full = accessor.allocateChunk(accessor.maxVertexCount, 0)!;
    accessor.recycleChunk(full);
    expect(full.meshBuffer.byteOffset).toBe(0);

    const next = accessor.allocateChunk(4, 6)!;
    expect(next.meshBuffer).toBe(full.meshBuffer);
    expect(next.vertexOffset).toBe(0);
    expect(next.meshBuffer.byteOffset).toBe(next.vb.byteLength);
});

test('回收中间块不截断后续数据，回收尾块后可继续合并两侧空闲区', () => {
    const head = accessor.allocateChunk(4, 6)!;
    const gap = accessor.allocateChunk(4, 6)!;
    const middle = accessor.allocateChunk(4, 6)!;
    const tail = accessor.allocateChunk(accessor.maxVertexCount - 12, 0)!;
    const buffer = head.meshBuffer;

    accessor.recycleChunk(gap);
    expect(buffer.byteOffset).toBe(buffer.vData.byteLength);
    accessor.recycleChunk(tail);
    expect(buffer.byteOffset).toBe(12 * accessor.vertexFormatBytes);
    accessor.recycleChunk(middle);
    expect(buffer.byteOffset).toBe(head.vb.byteLength);
});
