import { BitmapFont, Label, SpriteFrame } from '../../cocos/2d';
import { dynamicAtlasManager as atlas } from '../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { Texture2D } from '../../cocos/asset/assets';
import { Node } from '../../cocos/scene-graph/node';

// Use real packed frames without requiring a platform canvas in Jest.
function packedLabel (): Label {
    const label = new Node().addComponent(Label)!;
    jest.spyOn(label, 'updateRenderData').mockImplementation(() => {});
    const frame = new SpriteFrame();
    const texture = new Texture2D();
    texture.create(16, 16);
    frame.texture = texture;
    frame.packable = true;
    Object.assign(label, { _ttfSpriteFrame: frame });
    label.cacheMode = Label.CacheMode.BITMAP;
    atlas.packToDynamicAtlas(label, frame);
    expect(frame.original).toBeTruthy();
    return label;
}

const enabled = atlas.enabled;
beforeEach(() => {
    atlas.enabled = true;
    atlas.reset();
});

afterEach(() => {
    atlas.reset();
    atlas.enabled = enabled;
    jest.restoreAllMocks();
});

test('destroying a BITMAP label frees only its own atlas entry', () => {
    const first = packedLabel();
    const second = packedLabel();
    const page = second.ttfSpriteFrame!.texture;
    first.onDestroy();
    expect(atlas.atlasCount).toBe(1);
    expect(second.ttfSpriteFrame!.texture).toBe(page);
    expect(second.ttfSpriteFrame!.original).toBeTruthy();
    second.onDestroy();
    expect(atlas.atlasCount).toBe(0);
});

test('BITMAP and NONE round trips repack the current source without stale entries', () => {
    const label = packedLabel();
    const frame = label.ttfSpriteFrame!;
    const source = frame.original!._texture;
    for (let i = 0; i < 5; ++i) {
        label.cacheMode = Label.CacheMode.NONE;
        expect(frame.original).toBeNull();
        expect(frame.texture).toBe(source);
        expect(atlas.atlasCount).toBe(0);
        label.cacheMode = Label.CacheMode.BITMAP;
        atlas.packToDynamicAtlas(label, frame);
        expect(frame.original).toBeTruthy();
    }
    label.onDestroy();
    expect(atlas.atlasCount).toBe(0);
});

test('leaving BITMAP via CHAR releases the atlas and keeps the TTF source owned', () => {
    const label = packedLabel();
    const frame = label.ttfSpriteFrame!;
    label.cacheMode = Label.CacheMode.CHAR;
    expect(frame.original).toBeNull();
    expect(atlas.atlasCount).toBe(0);
    label.cacheMode = Label.CacheMode.NONE;
    expect(label.ttfSpriteFrame).toBe(frame);
    label.onDestroy();
});

test('switching to a bitmap font unregisters the previously packed TTF texture', () => {
    const label = packedLabel();
    const font = new BitmapFont();
    label.font = font;
    expect(label.ttfSpriteFrame!.original).toBeNull();
    expect(atlas.atlasCount).toBe(0);
    label.onDestroy();
    font.destroy();
});
