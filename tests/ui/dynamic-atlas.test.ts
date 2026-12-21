import { Label, SpriteFrame } from '../../cocos/2d';
import { Atlas, DynamicAtlasTexture } from '../../cocos/2d/utils/dynamic-atlas/atlas';
import { dynamicAtlasManager as manager } from '../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { API, BufferTextureCopy, Device, deviceManager, Format, Texture } from '../../cocos/gfx';
import { ImageAsset, Texture2D } from '../../cocos/asset/assets';
import { makeAtlasImage } from './atlas-image';

function makeFrame (width: number, height: number): SpriteFrame {
    const frame = new SpriteFrame();
    const texture = new Texture2D();
    texture.image = makeAtlasImage(width, height);
    frame.texture = texture;
    frame.packable = true;
    return frame;
}

test('在线合图能填满高图旁边的上下两个空位，失败的插入不影响后续图片', () => {
    const atlas = new Atlas(66, 66);
    const tall = atlas.insertSpriteFrame(makeFrame(30, 62))!;
    const upper = atlas.insertSpriteFrame(makeFrame(30, 30))!;
    expect(atlas.insertSpriteFrame(makeFrame(32, 30))).toBeNull();
    const lower = atlas.insertSpriteFrame(makeFrame(30, 30));
    expect(lower).not.toBeNull();
    expect(lower!.x).toBe(upper.x);
    expect(lower!.y).toBe(upper.y + 32);
    expect(tall.x + 32).toBe(upper.x);
    expect(atlas.insertSpriteFrame(makeFrame(1, 1))).toBeNull();
    atlas.destroy();
});

describe('动态图集管理器', () => {
    const { enabled, textureSize, maxAtlasCount } = manager;

    beforeEach(() => {
        manager.enabled = true;
        manager.textureSize = 66;
        manager.maxAtlasCount = 2;
    });

    afterEach(() => {
        manager.reset();
        manager.textureSize = textureSize;
        manager.maxAtlasCount = maxAtlasCount;
        manager.enabled = enabled;
    });

    test('拒绝超宽原图时不开页，达到页数上限后仍能回填前页', () => {
        expect(manager.insertSpriteFrame(makeFrame(63, 1))).toBeNull();
        expect(manager.atlasCount).toBe(0);
        const first = manager.insertSpriteFrame(makeFrame(30, 62))!;
        const second = manager.insertSpriteFrame(makeFrame(62, 62))!;
        expect(second.texture).not.toBe(first.texture);
        expect(manager.insertSpriteFrame(makeFrame(62, 62))).toBeNull();
        const last = manager.insertSpriteFrame(makeFrame(30, 62))!;
        expect(last.texture).toBe(first.texture);
        expect(last.x).toBe(first.x + 32);
        expect(manager.atlasCount).toBe(2);
    });

    test('可变画布的实际尺寸超出纹理时不覆盖相邻区域', () => {
        const frame = makeFrame(30, 30);
        const image = jest.spyOn(frame.texture as Texture2D, 'image', 'get').mockReturnValue(makeAtlasImage(62, 30));
        try {
            expect(manager.insertSpriteFrame(frame)).toBeNull();
            expect(manager.atlasCount).toBe(0);
        } finally {
            image.mockRestore();
        }
    });

    test('上传失败不额外开页，也不按空间不足缓存拒绝结果', () => {
        const first = makeFrame(30, 62);
        const next = makeFrame(30, 62);
        const upload = jest.spyOn(DynamicAtlasTexture.prototype, 'drawTextureAt');
        try {
            upload.mockReturnValueOnce(false);
            manager.packToDynamicAtlas(null, first);
            expect(manager.atlasCount).toBe(0);
            expect(first.original).toBeNull();
            manager.packToDynamicAtlas(null, first);
            expect(manager.atlasCount).toBe(1);

            for (const limit of [2, 1]) {
                manager.maxAtlasCount = limit;
                upload.mockReturnValueOnce(false);
                manager.packToDynamicAtlas(null, next);
                expect(next.original).toBeNull();
                expect(manager.atlasCount).toBe(1);
            }
            manager.packToDynamicAtlas(null, next);
            expect(next.texture).toBe(first.texture);
            expect(next.original).not.toBeNull();
        } finally {
            upload.mockRestore();
        }
    });

    test('原图数据丢失时保留原纹理，恢复数据后可以重新合图', () => {
        const frame = makeFrame(8, 15);
        const texture = frame.texture as Texture2D;
        const image = texture.image!;
        const canvas = image.data as HTMLCanvasElement;
        image.reset({ width: 8, height: 15, _data: null, _compressed: false, format: image.format });
        manager.packToDynamicAtlas(null, frame);
        expect(manager.atlasCount).toBe(0);
        expect(frame.original).toBeNull();
        expect(frame.texture).toBe(texture);
        image.reset(canvas);
        manager.packToDynamicAtlas(null, frame);
        expect(frame.original).not.toBeNull();
    });

    test('未达到页数上限时优先开新页，让后续相邻帧留在同一页', () => {
        manager.maxAtlasCount = 3;
        const first = manager.insertSpriteFrame(makeFrame(30, 62))!;
        manager.insertSpriteFrame(makeFrame(62, 62));
        const third = manager.insertSpriteFrame(makeFrame(30, 62))!;
        const fourth = manager.insertSpriteFrame(makeFrame(30, 62))!;
        expect(third.texture).not.toBe(first.texture);
        expect(fourth.texture).toBe(third.texture);
        expect(manager.atlasCount).toBe(3);
    });

    test('满页拒绝只对当前尺寸有效，纹理缩小或空位释放后可以重试', () => {
        manager.maxAtlasCount = 1;
        const a = makeFrame(30, 62);
        manager.packToDynamicAtlas(null, a);
        const b = makeFrame(62, 62);
        const c = makeFrame(30, 62);
        expect(manager.insertSpriteFrame(b)).toBeNull();
        expect(manager.insertSpriteFrame(b)).toBeNull();
        (b.texture as Texture2D).image = makeAtlasImage(30, 62);
        manager.packToDynamicAtlas(null, b);
        expect(b.original).not.toBeNull();
        expect(manager.insertSpriteFrame(c)).toBeNull();
        manager.deleteAtlasSpriteFrame(a);
        expect(a.original).toBeNull();
        manager.packToDynamicAtlas(null, c);
        expect(c.original).not.toBeNull();
        expect(c.texture === b.texture).toBe(true);
    });

    test('满页后重复提交同一纹理不再读取原图，增加页数后可以重试', () => {
        manager.maxAtlasCount = 1;
        manager.packToDynamicAtlas(null, makeFrame(62, 62));
        const waiting = makeFrame(30, 30);
        manager.packToDynamicAtlas(null, waiting);
        expect(waiting.original).toBeNull();

        const image = jest.spyOn(waiting.texture as Texture2D, 'image', 'get');
        try {
            manager.packToDynamicAtlas(null, waiting);
            expect(image).not.toHaveBeenCalled();
            manager.maxAtlasCount = 2;
            manager.packToDynamicAtlas(null, waiting);
            expect(waiting.original).not.toBeNull();
        } finally {
            image.mockRestore();
        }
    });

    test('移除共享帧不触发满页重试，最后一帧释放空位后可以合入', () => {
        manager.maxAtlasCount = 1;
        const first = makeFrame(62, 62);
        manager.packToDynamicAtlas(null, first);
        const shared = first.clone();
        const waiting = makeFrame(30, 30);
        manager.packToDynamicAtlas(null, waiting);
        const image = jest.spyOn(waiting.texture as Texture2D, 'image', 'get');
        try {
            manager.deleteAtlasSpriteFrame(first);
            manager.packToDynamicAtlas(null, waiting);
            expect(image).not.toHaveBeenCalled();
            expect(waiting.original).toBeNull();
            manager.deleteAtlasSpriteFrame(shared);
            manager.packToDynamicAtlas(null, waiting);
            expect(waiting.original).not.toBeNull();
        } finally {
            image.mockRestore();
        }
    });

    test('连续插入和删除时所有存活帧的防渗色边界始终互不覆盖', () => {
        let seed = 451;
        const next = (limit: number): number => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return Math.floor(seed / 4294967296 * limit);
        };
        const live: SpriteFrame[] = [];
        manager.textureSize = 128;
        manager.maxAtlasCount = 3;
        for (let i = 0; i < 1000; ++i) {
            if (live.length && next(3) === 0) {
                const [removed] = live.splice(next(live.length), 1);
                manager.deleteAtlasSpriteFrame(removed);
                expect(removed.original).toBeNull();
            }
            const frame = makeFrame(1 + next(58), 1 + next(58));
            manager.packToDynamicAtlas(null, frame);
            if (!frame.original) continue;
            const { x, y, width, height } = frame.rect;
            expect(Math.min(x, y)).toBeGreaterThanOrEqual(2);
            expect(Math.max(x + width, y + height)).toBeLessThanOrEqual(126);
            const overlap = live.some((other) => {
                const rect = other.rect;
                return frame.texture === other.texture
                    && x < rect.x + rect.width + 2 && rect.x < x + width + 2
                    && y < rect.y + rect.height + 2 && rect.y < y + height + 2;
            });
            expect(overlap).toBe(false);
            live.push(frame);
        }
        manager.reset();
        for (const frame of live) expect(frame.original).toBeNull();
    });

    test('跨页复用整张纹理，最后一帧删除后才允许复用空位', () => {
        const first = makeFrame(30, 62);
        const shared = new SpriteFrame();
        shared.texture = first.texture;
        shared.packable = true;
        shared.rect.x = 3;
        shared.rect.y = 5;
        shared.rect.width = 10;
        shared.rect.height = 12;
        manager.packToDynamicAtlas(null, first);
        const neighbor = makeFrame(30, 62);
        manager.packToDynamicAtlas(null, neighbor);
        manager.packToDynamicAtlas(null, makeFrame(30, 62));
        manager.packToDynamicAtlas(null, shared);
        expect(shared.texture === first.texture).toBe(true);
        expect(shared.rect.x).toBe(first.rect.x + 3);
        expect(shared.rect.y).toBe(first.rect.y + 5);

        manager.deleteAtlasSpriteFrame(first);
        manager.packToDynamicAtlas(null, makeFrame(30, 62));
        expect(manager.insertSpriteFrame(makeFrame(30, 62))).toBeNull();
        expect(shared.original).not.toBeNull();
        const x = shared.rect.x - 3;
        manager.deleteAtlasSpriteFrame(shared);
        const next = manager.insertSpriteFrame(makeFrame(30, 62))!;
        expect(next.x).toBe(x);
        expect(next.texture === neighbor.texture).toBe(true);
        expect(shared.rect.x).toBe(3);
        expect(shared.rect.y).toBe(5);
    });

    test('克隆已合图的帧后，销毁原帧不能释放克隆仍在用的像素', () => {
        const frame = makeFrame(62, 62);
        const source = frame.texture;
        manager.packToDynamicAtlas(null, frame);
        const atlasTexture = frame.texture;
        const clone = frame.clone();
        frame.destroy();
        expect(manager.atlasCount).toBe(1);
        expect(clone.texture === atlasTexture).toBe(true);
        manager.deleteAtlasTexture(source);
        expect(manager.atlasCount).toBe(0);
        expect(clone.texture === source).toBe(true);
        expect(clone.original).toBeNull();
    });

    test('位图文字切换缓存模式后不再占用已合图的区域', () => {
        class BitmapLabel extends Label {
            protected _ttfSpriteFrame = makeFrame(30, 30);
            public updateRenderData (): void {}
        }
        const label = new BitmapLabel();
        label.cacheMode = Label.CacheMode.BITMAP;
        manager.packToDynamicAtlas(label, label.ttfSpriteFrame);
        expect(manager.atlasCount).toBe(1);
        label.cacheMode = Label.CacheMode.NONE;
        expect(manager.atlasCount).toBe(0);
    });
});

test.each(['画布', 'Uint8Array', 'DataView'])('原生合图在一次提交中只上传%s和防渗色的边缘像素', (kind) => {
    const atlas = new Atlas(66, 66);
    const frame = makeFrame(8, 15);
    const texture = frame.texture as Texture2D;
    const bytes = new Uint8Array(8 * 15 * 4 + 12).subarray(12);
    if (kind !== '画布') {
        texture.image = new ImageAsset({
            width: 8,
            height: 15,
            _compressed: false,
            format: Format.RGBA8,
            _data: kind === 'Uint8Array' ? bytes : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        });
    }
    const copies: BufferTextureCopy[] = [];
    const copy = jest.fn((images, _target, regions: BufferTextureCopy[]) => {
        expect(images.length).toBe(regions.length);
        for (const image of images) {
            if (kind === '画布') {
                expect(image).toBe(texture.image!.data);
            } else {
                expect(image).toBeInstanceOf(Uint8Array);
                expect(image.buffer).toBe(bytes.buffer);
                expect(image.byteOffset).toBe(bytes.byteOffset);
                expect(image.byteLength).toBe(bytes.byteLength);
            }
        }
        for (const region of regions) copies.push(new BufferTextureCopy().copy(region));
    });
    const device = {
        gfxAPI: API.GLES3,
        copyTexImagesToTexture: kind === '画布' ? copy : jest.fn(),
        copyBuffersToTexture: kind === '画布' ? jest.fn() : copy,
    } as unknown as Device;
    const target = jest.spyOn(DynamicAtlasTexture.prototype, 'getGFXTexture').mockReturnValue({} as Texture);
    const gfx = jest.spyOn(deviceManager, 'gfxDevice', 'get').mockReturnValue(device);
    try {
        const pos = atlas.insertSpriteFrame(frame)!;
        expect(copy).toHaveBeenCalledTimes(1);
        const pixels = new Map<number, number>();
        for (const { buffOffset, buffStride, texExtent, texOffset } of copies) {
            for (let y = 0; y < texExtent.height; ++y) {
                for (let x = 0; x < texExtent.width; ++x) {
                    const key = (texOffset.y + y) * 66 + texOffset.x + x;
                    expect(pixels.has(key)).toBe(false);
                    pixels.set(key, buffOffset / 4 + y * (buffStride || texExtent.width) + x);
                }
            }
        }
        expect(pixels.size).toBe(10 * 17);
        for (let y = -1; y <= 15; ++y) {
            for (let x = -1; x <= 8; ++x) {
                const src = Math.min(14, Math.max(0, y)) * 8 + Math.min(7, Math.max(0, x));
                expect(pixels.get((pos.y + y) * 66 + pos.x + x)).toBe(src);
            }
        }
    } finally {
        gfx.mockRestore();
        target.mockRestore();
        atlas.destroy();
    }
});
