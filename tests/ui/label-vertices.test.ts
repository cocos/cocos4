import { BitmapFont, Label, SpriteFrame, UITransform } from '../../cocos/2d';
import { CanvasPool } from '../../cocos/2d/assembler/label/font-utils';
import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { Texture2D } from '../../cocos/asset/assets';
import { CCObject } from '../../cocos/core/data/object';
import { Color, director, Node } from '../../exports/base';
import { makeAtlasImage } from './atlas-image';

function makeFont (): BitmapFont {
    const texture = new Texture2D();
    texture.image = makeAtlasImage(32, 16);
    const font = new BitmapFont();
    font.spriteFrame = new SpriteFrame();
    font.spriteFrame.texture = texture;
    font.spriteFrame.packable = false;
    font.fontSize = 16;
    font.fntConfig = {
        fontSize: 16,
        commonHeight: 16,
        fontDefDictionary: {
            ['A'.charCodeAt(0)]: { rect: { x: 0, y: 0, width: 12, height: 16 }, xOffset: 0, yOffset: 0, xAdvance: 12 },
            ['甲'.charCodeAt(0)]: { rect: { x: 16, y: 0, width: 16, height: 16 }, xOffset: 0, yOffset: 0, xAdvance: 16 },
        },
        kerningDict: {},
    };
    font.onLoaded();
    return font;
}

const root = director.root as unknown as { _batcher: Batcher2D };
const previousBatcher = root._batcher;
let label: Label;

beforeAll(() => {
    root._batcher = new Batcher2D(director.root!);
});

afterAll(() => {
    root._batcher.destroy();
    root._batcher = previousBatcher;
});

afterEach(() => {
    label.node.destroy();
    CCObject._deferredDestroy();
    jest.restoreAllMocks();
});

describe.each(['BMFont', 'CHAR'])('%s 顶点复用', (mode) => {
    beforeEach(() => {
        const node = new Node();
        node.addComponent(UITransform);
        label = node.addComponent(Label);
        label.fontSize = 16;
        label.lineHeight = 20;
        label.string = 'A甲A';
        if (mode === 'BMFont') {
            label.font = makeFont();
        } else {
            const canvas = document.createElement('canvas');
            const context = {
                measureText: () => ({ width: 16 }),
                clearRect: jest.fn(),
                fillRect: jest.fn(),
                fillText: jest.fn(),
            } as unknown as CanvasRenderingContext2D;
            jest.spyOn(CanvasPool.getInstance(), 'get').mockReturnValue({ canvas, context });
            jest.spyOn(CanvasPool.getInstance(), 'put').mockImplementation(() => {});
            label.cacheMode = Label.CacheMode.CHAR;
        }
    });

    test('可见字符数不变时原地更新坐标和 UV', () => {
        const data = label.renderData!;
        const vertices = data.data.slice();
        expect(vertices).toHaveLength(12);
        const { u, y } = vertices[8];
        const chunk = data.chunk;
        const clone = jest.spyOn(Color.prototype, 'clone');
        label.string = '甲\nA甲';
        label.updateRenderData();
        expect(clone).not.toHaveBeenCalled();
        expect(data.chunk).toBe(chunk);
        expect(data.data).toHaveLength(vertices.length);
        expect(data.data.every((vertex, i) => vertex === vertices[i])).toBe(true);
        expect(data.data[8].y).not.toBe(y);
        expect(data.data[8].u).not.toBe(u);
        expect(chunk.vb[8 * data.floatStride + 3]).toBeCloseTo(data.data[8].u);
    });

    test('缩短、清空、恢复后只为超出原容量的字符创建顶点', () => {
        const data = label.renderData!;
        const vertices = data.data.slice();
        const clone = jest.spyOn(Color.prototype, 'clone');
        for (const text of ['甲', '', 'A甲A', 'A甲A甲']) {
            label.string = text;
            label.updateRenderData();
            expect(data.dataLength).toBe(text.length * 4);
            expect(data.vertexCount).toBe(text.length * 4);
            expect(data.indexCount).toBe(text.length * 6);
            const buffer = label.textRenderData.vertexBuffer;
            expect(data.data.every((vertex, i) => vertex === buffer[i])).toBe(true);
        }
        expect(vertices.every((vertex, i) => vertex === data.data[i])).toBe(true);
        expect(clone).toHaveBeenCalledTimes(4);
    });

    test('Web 裁剪后每帧只提交可见字形的索引', () => {
        label.overflow = Label.Overflow.CLAMP;
        label.horizontalAlign = Label.HorizontalAlign.LEFT;
        label.enableWrapText = false;
        label.node.getComponent(UITransform)!.setContentSize(16, 20);
        label.updateRenderData();
        const { chunk, vertexCount } = label.renderData!;
        expect(vertexCount).toBe(4);
        const { meshBuffer, vertexOffset } = chunk;
        const expected = [0, 1, 2, 1, 3, 2].map((index) => index + vertexOffset);
        for (let i = 0; i < 2; ++i) {
            meshBuffer.indexOffset = 0;
            meshBuffer.iData.fill(0, 0, 6);
            label.getAssembler().fillBuffers!(label, root._batcher);
            expect(meshBuffer.indexOffset).toBe(6);
            expect(Array.from(meshBuffer.iData.slice(0, 6))).toEqual(expected);
        }
    });
});
