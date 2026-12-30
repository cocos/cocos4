import { Sprite, SpriteFrame } from '../../cocos/2d';
import { DynamicAtlasManager } from '../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { Rect } from '../../cocos/core';
import { Texture2D } from '../../cocos/asset/assets';

function makeFrame (width: number, height = width): SpriteFrame {
    const texture = new Texture2D();
    texture.create(width, height);
    const frame = new SpriteFrame();
    frame.texture = texture;
    frame.packable = true;
    return frame;
}

test.each([1, 5])('overflow and release preserve later batching with %i atlas pages', (pages) => {
    const manager = new DynamicAtlasManager();
    const sprite = new Sprite();
    manager.textureSize = 64;
    manager.maxAtlasCount = pages;
    manager.enabled = true;
    const frames = Array.from({ length: pages + 2 }, () => makeFrame(48));
    const small = [makeFrame(8), makeFrame(8)];
    try {
        for (const frame of frames) manager.packToDynamicAtlas(sprite, frame);
        expect(manager.atlasCount).toBe(pages);
        expect(frames.filter((frame) => frame.original)).toHaveLength(pages);
        for (const frame of frames) {
            manager.deleteAtlasSpriteFrame(frame);
            frame._resetDynamicAtlasFrame();
        }
        expect(manager.atlasCount).toBe(0);
        // No reset here. The next ordinary frames must be able to share the first page.
        for (const frame of small) manager.packToDynamicAtlas(sprite, frame);
        expect(small.every((frame) => !!frame.original)).toBe(true);
        expect(manager.atlasCount).toBe(1);
        expect(small[0].texture).toBe(small[1].texture);
    } finally {
        manager.enabled = false;
        for (const frame of [...frames, ...small]) {
            frame.texture.destroy();
            frame.destroy();
        }
    }
});

test.each([64, 1024, 2048])('reject oversize textures before allocating a %i px atlas', (size) => {
    const manager = new DynamicAtlasManager();
    const sprite = new Sprite();
    manager.textureSize = size;
    manager.enabled = true;
    const limit = size - 4;
    const wide = makeFrame(limit + 1, 8);
    const tall = makeFrame(8, limit + 1);
    const exact = makeFrame(limit);
    try {
        // The whole texture is uploaded even for a sub-rect.
        wide.rect = new Rect(0, 0, 8, 8);
        for (const frame of [tall, wide, tall, wide]) {
            const source = frame.texture;
            manager.packToDynamicAtlas(sprite, frame);
            expect(frame.original).toBeNull();
            expect(frame.texture).toBe(source);
            expect(manager.atlasCount).toBe(0);
        }
        manager.packToDynamicAtlas(sprite, exact);
        expect(manager.atlasCount).toBe(1);
        expect(exact.original).toBeTruthy();
        expect(exact.rect.x + exact.rect.width).toBe(size - 2);
        expect(exact.rect.y + exact.rect.height).toBe(size - 2);
    } finally {
        manager.enabled = false;
        for (const frame of [wide, tall, exact]) {
            frame.texture.destroy();
            frame.destroy();
        }
    }
});

test('failed writes leave the last row usable and respect the actual page size', () => {
    const manager = new DynamicAtlasManager();
    const sprite = new Sprite();
    manager.textureSize = 64;
    manager.maxAtlasCount = 1;
    manager.enabled = true;
    const first = makeFrame(36, 45);
    const wide = makeFrame(61, 8);
    const tall = makeFrame(8, 61);
    const wrapped = makeFrame(30, 24);
    const last = makeFrame(22, 45);
    try {
        manager.packToDynamicAtlas(sprite, first);
        // The size setting affects new pages only.
        manager.textureSize = 128;
        for (const frame of [wide, tall, wrapped]) {
            manager.packToDynamicAtlas(sprite, frame);
            expect(frame.original).toBeNull();
        }
        manager.packToDynamicAtlas(sprite, last);
        expect(last.texture).toBe(first.texture);
        expect(last.rect.x).toBe(40);
        expect(last.rect.y).toBe(2);
        manager.maxAtlasCount = 2;
        manager.packToDynamicAtlas(sprite, wide);
        expect(wide.original).toBeTruthy();
        expect(wide.texture.width).toBe(128);
    } finally {
        manager.enabled = false;
        for (const frame of [first, wide, tall, wrapped, last]) {
            frame.texture.destroy();
            frame.destroy();
        }
    }
});
