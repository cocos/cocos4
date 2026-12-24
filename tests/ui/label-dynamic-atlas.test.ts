import { BitmapFont, Label, SpriteFrame, UITransform } from '../../cocos/2d';
import { CanvasPool } from '../../cocos/2d/assembler/label/font-utils';
import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import { dynamicAtlasManager as manager } from '../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { Texture2D } from '../../cocos/asset/assets';
import { CCObject } from '../../cocos/core/data/object';
import { director, Node } from '../../exports/base';
import { makeAtlasImage } from './atlas-image';

function makeFrame (): SpriteFrame {
    const frame = new SpriteFrame();
    const texture = new Texture2D();
    texture.image = makeAtlasImage(32, 32);
    frame.texture = texture;
    frame.packable = true;
    return frame;
}

function makeFont (): BitmapFont {
    const font = new BitmapFont();
    font.spriteFrame = makeFrame();
    font.fontSize = 16;
    font.fntConfig = {
        fontSize: 16,
        commonHeight: 16,
        fontDefDictionary: {
            65: { rect: { x: 0, y: 0, width: 12, height: 16 }, xOffset: 0, yOffset: 0, xAdvance: 12 },
        },
        kerningDict: {},
    };
    font.onLoaded();
    return font;
}

describe('文字更新不能覆盖共享动态图集', () => {
    const { enabled, textureSize } = manager;
    const root = director.root as unknown as { _batcher: Batcher2D | null };
    let previousBatcher: Batcher2D | null;
    let node: Node;
    let label: Label;

    beforeAll(() => {
        previousBatcher = root._batcher;
        root._batcher = new Batcher2D(director.root!);
    });

    afterAll(() => {
        root._batcher?.destroy();
        root._batcher = previousBatcher;
    });

    beforeEach(() => {
        manager.enabled = true;
        manager.textureSize = 256;
        // 仅替代测试环境缺少的画布绘制接口，保留实际的文字排版、上传和合图流程。
        const canvas = document.createElement('canvas');
        const context = {
            measureText: () => ({ width: 16 }),
            clearRect: jest.fn(),
            fillRect: jest.fn(),
            fillText: jest.fn(),
        } as unknown as CanvasRenderingContext2D;
        jest.spyOn(CanvasPool.getInstance(), 'get').mockReturnValue({ canvas, context });
        jest.spyOn(CanvasPool.getInstance(), 'put').mockImplementation(() => {});
        node = new Node('文字');
        node.addComponent(UITransform);
        label = node.addComponent(Label);
        label.string = 'A';
        label.fontSize = 16;
        label.lineHeight = 20;
        label.cacheMode = Label.CacheMode.BITMAP;
        label.updateRenderData(true);
    });

    afterEach(() => {
        node.destroy();
        CCObject._deferredDestroy();
        manager.reset();
        manager.textureSize = textureSize;
        manager.enabled = enabled;
        jest.restoreAllMocks();
    });

    test('使用位图字体期间退出缓存，再切回系统字体时只重建文字自己的纹理', () => {
        const textFrame = label.ttfSpriteFrame!;
        const original = textFrame.original!._texture;
        const page = textFrame.texture;
        const gpu = page.getGFXTexture();
        expect(gpu).not.toBeNull();
        const neighbor = makeFrame();
        manager.packToDynamicAtlas(null, neighbor);
        expect(neighbor.texture).toBe(page);
        const uv = neighbor.uv.slice();
        const font = makeFont();
        label.font = font;
        label.cacheMode = Label.CacheMode.NONE;
        expect(textFrame.original).toBeNull();
        expect(textFrame.texture).toBe(original);
        expect(font.spriteFrame!.texture).toBe(page);
        label.font = null;
        expect([page.width, page.height]).toEqual([256, 256]);
        expect(page.getGFXTexture()).toBe(gpu);
        expect(textFrame.original).toBeNull();
        expect(textFrame.texture).toBe(original);
        expect(neighbor.texture).toBe(page);
        expect(neighbor.uv).toEqual(uv);
        manager.deleteAtlasSpriteFrame(neighbor);
        manager.deleteAtlasSpriteFrame(font.spriteFrame!);
        expect(manager.atlasCount).toBe(0);
    });

    test('即使缓存已关闭，上传前也会还原仍引用图集的文字帧', () => {
        label.cacheMode = Label.CacheMode.NONE;
        const frame = label.ttfSpriteFrame!;
        const original = frame.texture;
        manager.packToDynamicAtlas(null, frame);
        const page = frame.texture;
        const neighbor = makeFrame();
        manager.packToDynamicAtlas(null, neighbor);
        expect(frame.original).not.toBeNull();
        expect(neighbor.texture).toBe(page);
        label.string = 'AA';
        label.updateRenderData(true);
        expect([page.width, page.height]).toEqual([256, 256]);
        expect(frame.texture).toBe(original);
        expect(frame.original).toBeNull();
        manager.deleteAtlasSpriteFrame(neighbor);
        expect(manager.atlasCount).toBe(0);
    });
});
