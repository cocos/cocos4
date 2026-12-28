import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { Texture2D } from '../../cocos/asset/assets';
import { CCObject } from '../../cocos/core/data/object';
import { MotionStreak } from '../../cocos/particle-2d';
import { director, Node } from '../../exports/base';
import { mockEnv } from '../utils/mock-cc-env';

const batcher = new Batcher2D(director.root!);

beforeAll(() => {
    jest.spyOn(director.root!, 'batcher2D', 'get').mockReturnValue(batcher);
});

afterAll(() => {
    batcher.destroy();
    jest.restoreAllMocks();
});

test.each(['Web', 'JSB'])('%s 拖尾扩容和重置后只提交有效段，正确处理顶点与索引偏移', (platform) => {
    const jsb = platform === 'JSB';
    const node = new Node();
    const streak = node.addComponent(MotionStreak);
    const texture = new Texture2D();
    streak.texture = texture;
    const assembler = streak.getAssembler();
    const data = streak.requestRenderData();
    // 在拖尾前保留一个四边形，让顶点和索引从不同的非零位置开始。
    const previous = data.accessor.allocateChunk(4, 6)!;
    const buffer = previous.meshBuffer;
    const env = mockEnv('JSB', jsb);
    try {
        // 使用实际的缓冲分配与索引写入逻辑，跳过对原生绘制对象的绑定。
        data.multiOwner = jsb;
        buffer.initSharedBuffer();
        if (jsb) Object.assign(node, { _getFinalOpacity: () => 1 });
        buffer.indexOffset = 6;
        jest.spyOn(streak, 'requestRenderData').mockReturnValueOnce(data);
        assembler.createData!(streak);

        const expected: number[] = [];
        for (const segments of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0, 1]) {
            if (segments === 0) {
                streak.reset();
                expected.length = 0;
            } else {
                const start = 4 + (segments - 1) * 2;
                expected.push(start, start + 2, start + 1, start + 1, start + 2, start + 3);
            }
            buffer.indexOffset = 6;
            buffer.iData.fill(0xffff, 0, 128);
            node.setPosition(segments * 10, 0, 0);
            assembler.update!(streak, 1 / 60);
            expect(data.indexCount).toBe(segments * 6);
            if (jsb) {
                expect(Array.from(data.chunk.ib.slice(0, data.indexCount))).toEqual(expected);
                expect(buffer.indexOffset).toBe(6);
            } else {
                assembler.fillBuffers!(streak, batcher);
                expect(buffer.indexOffset).toBe(6 + expected.length);
                expect(Array.from(buffer.iData.slice(6, buffer.indexOffset))).toEqual(expected);
            }
            expect(buffer.iData[5]).toBe(0xffff);
            expect(buffer.iData[buffer.indexOffset]).toBe(0xffff);
        }
    } finally {
        env.restore();
        data.accessor.recycleChunk(previous);
        streak.destroyRenderData();
        node.destroy();
        texture.destroy();
        CCObject._deferredDestroy();
    }
});
