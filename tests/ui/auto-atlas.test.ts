import { Sprite, SpriteFrame } from '../../cocos/2d';
import { dynamicAtlasManager } from '../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { Texture2D } from '../../cocos/asset/assets';
import { makeAtlasImage } from './atlas-image';

test('缺少可上传的图片时等待原图就绪后再合图', () => {
    dynamicAtlasManager.enabled = true;
    const sprite = new Sprite();
    dynamicAtlasManager.packToDynamicAtlas(sprite, null);
    expect(dynamicAtlasManager.atlasCount).toBe(0);

    const spriteFrame_0 = new SpriteFrame();
    dynamicAtlasManager.packToDynamicAtlas(sprite, spriteFrame_0);
    expect(dynamicAtlasManager.atlasCount).toBe(0);

    spriteFrame_0.packable = true;
    dynamicAtlasManager.packToDynamicAtlas(sprite, spriteFrame_0);
    expect(dynamicAtlasManager.atlasCount).toBe(0);

    const texture_0 = new Texture2D();
    spriteFrame_0.texture = texture_0;
    dynamicAtlasManager.packToDynamicAtlas(sprite, spriteFrame_0);
    expect(dynamicAtlasManager.atlasCount).toBe(0);

    texture_0.create(1, 1);
    spriteFrame_0.packable = true;
    dynamicAtlasManager.packToDynamicAtlas(sprite, spriteFrame_0);
    expect(dynamicAtlasManager.atlasCount).toBe(0);
    expect(spriteFrame_0.original).toBeNull();

    texture_0.image = makeAtlasImage(1, 1);
    spriteFrame_0.packable = true;
    dynamicAtlasManager.packToDynamicAtlas(sprite, spriteFrame_0);
    expect(dynamicAtlasManager.atlasCount).toBe(1);
    expect(spriteFrame_0.original).not.toBeNull();
});

test('精灵帧移出图集后可以重新合图', () => {
    dynamicAtlasManager.reset();

    const sprite = new Sprite();
    const spriteFrame_0 = new SpriteFrame();
    const texture_0 = new Texture2D();
    spriteFrame_0.texture = texture_0;
    texture_0.image = makeAtlasImage(1, 1);
    spriteFrame_0.packable = true;
    dynamicAtlasManager.packToDynamicAtlas(sprite, spriteFrame_0);
    expect(dynamicAtlasManager.atlasCount).toBe(1);
    expect(spriteFrame_0.original).not.toBeNull();

    dynamicAtlasManager.deleteAtlasSpriteFrame(spriteFrame_0);
    expect(dynamicAtlasManager.atlasCount).toBe(0);
    expect(spriteFrame_0.original).toBeNull();

    dynamicAtlasManager.packToDynamicAtlas(sprite, spriteFrame_0);
    expect(dynamicAtlasManager.atlasCount).toBe(1);
    expect(spriteFrame_0.original).not.toBeNull();
});

test('达到图集页数上限后拒绝超出容量的图片', () => {
    dynamicAtlasManager.reset();
    dynamicAtlasManager.enabled = true;
    dynamicAtlasManager.maxAtlasCount = 2;
    dynamicAtlasManager.textureSize = 500;

    for (let i = 0; i < 10; ++i) {
        const spriteFrame = new SpriteFrame();
        const texture = new Texture2D();
        texture.image = makeAtlasImage(200, 200);
        spriteFrame.texture = texture;
        spriteFrame.packable = true;
        const packed = dynamicAtlasManager.insertSpriteFrame(spriteFrame);
        if (i < 8) expect(packed).not.toBeNull();
        else expect(packed).toBeNull();
    }
});
