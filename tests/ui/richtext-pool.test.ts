import { Label, Sprite, SpriteFrame } from '../../cocos/2d';
import { RichText } from '../../cocos/2d/components/rich-text';
import { dynamicAtlasManager as atlas } from '../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { Texture2D } from '../../cocos/asset/assets';
import { CCObject } from '../../cocos/core';
import { Node } from '../../cocos/scene-graph/node';

const enabled = atlas.enabled;

beforeEach(() => {
    atlas.enabled = true;
    atlas.reset();
    jest.spyOn(Label.prototype, 'updateRenderData').mockImplementation(() => {});
});

afterEach(() => {
    CCObject._deferredDestroy();
    atlas.reset();
    atlas.enabled = enabled;
    jest.restoreAllMocks();
});

function packedSegment (rich: RichText) {
    const seg = rich['_createFontLabel']('Test');
    const label = seg.comp as Label;
    if (!label.ttfSpriteFrame) {
        const frame = new SpriteFrame();
        const texture = new Texture2D();
        texture.create(16, 16);
        frame.texture = texture;
        frame.packable = true;
        Object.assign(label, { _ttfSpriteFrame: frame });
        label.cacheMode = Label.CacheMode.BITMAP;
    }
    atlas.packToDynamicAtlas(label, label.ttfSpriteFrame!);
    expect(label.ttfSpriteFrame!.original).toBeTruthy();
    return seg;
}

test.each(['clear', 'destroy'])('ordinary BITMAP segments release atlas slots on %s, including overflow', (action) => {
    const rich = new Node().addComponent(RichText)!;
    for (let round = 0; round < 3; ++round) {
        const segments = Array.from({ length: 30 }, () => packedSegment(rich));
        for (const seg of segments) {
            seg.node.parent = rich.node;
            rich['_segments'].push(seg);
        }
        if (action === 'clear') rich['_resetState']();
        else {
            rich.onDestroy();
            rich['_segments'].length = 0;
        }
        CCObject._deferredDestroy();
        expect(atlas.atlasCount).toBe(0);
        const reusable = segments.filter(seg => seg.node.isValid);
        expect(reusable).toHaveLength(20);
        for (const seg of reusable) {
            expect(seg.node.parent).toBeNull();
            expect((seg.comp as Label).ttfSpriteFrame!.original).toBeNull();
        }
    }
    rich.node.destroy();
});

test('a pending measurement cannot pin a page and a live sibling keeps its frame', () => {
    const rich = new Node().addComponent(RichText)!;
    const live = packedSegment(rich);
    const measured = packedSegment(rich);
    rich['_labelSegmentsCache'].push(measured);
    rich['_resetState']();
    expect((measured.comp as Label).ttfSpriteFrame!.original).toBeNull();
    expect((live.comp as Label).ttfSpriteFrame!.original).toBeTruthy();
    expect(atlas.atlasCount).toBe(1);
    live.node.destroy();
    CCObject._deferredDestroy();
    expect(atlas.atlasCount).toBe(0);
    rich.node.destroy();
});

test('an immediate relayout reuses the last label without dropping its atlas page', () => {
    const rich = new Node().addComponent(RichText)!;
    const seg = packedSegment(rich);
    seg.node.parent = rich.node;
    rich['_resetState'](true);
    expect(atlas.atlasCount).toBe(1);
    const next = rich['_createFontLabel']('Changed');
    expect(next.node).toBe(seg.node);
    next.node.parent = rich.node;
    rich['_resetState']();
    expect(atlas.atlasCount).toBe(0);
    rich.node.destroy();
});

test('recycling image children drops overflow without destroying their shared frame', () => {
    const rich = new Node().addComponent(RichText)!;
    const frame = new SpriteFrame();
    const images = Array.from({ length: 12 }, () => {
        const node = new Node('RICHTEXT_Image_CHILD');
        node.addComponent(Sprite)!.spriteFrame = frame;
        node.parent = rich.node;
        return node;
    });
    rich['_resetState']();
    CCObject._deferredDestroy();
    expect(images.filter(node => node.isValid)).toHaveLength(10);
    expect(frame.isValid).toBe(true);
    rich.node.destroy();
});

test('shrinking an ordinary paragraph releases only the unused tail of the pool', () => {
    const owner = new Node();
    const rich = owner.addComponent(RichText)!;
    const segments = Array.from({ length: 4 }, () => packedSegment(rich));
    for (const seg of segments) {
        seg.node.parent = owner;
        rich['_segments'].push(seg);
    }
    rich['_labelChildrenNum'] = segments.length;
    rich.cacheMode = Label.CacheMode.BITMAP;
    rich.string = 'Only <color=#ff0000>two</color>';
    jest.spyOn(rich, 'enabledInHierarchy', 'get').mockReturnValue(true);
    rich['_updateRichText']();
    expect(owner.children).toHaveLength(2);
    for (const seg of segments) {
        expect(!!(seg.comp as Label).ttfSpriteFrame!.original).toBe(seg.node.parent === owner);
    }
    rich.string = '';
    expect(atlas.atlasCount).toBe(0);
    owner.destroy();
});
