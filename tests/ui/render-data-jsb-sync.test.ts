import { Sprite, SpriteFrame, UITransform } from '../../cocos/2d';
import { Batcher2D } from '../../cocos/2d/renderer/batcher-2d';
import type { NativeRenderDrawInfo } from '../../cocos/2d/renderer/native-2d';
import { RenderData } from '../../cocos/2d/renderer/render-data';
import { AttrUInt8ArrayView, AttrUInt32ArrayView, RenderDrawInfo } from '../../cocos/2d/renderer/render-draw-info';
import { vfmtPosUvColor, vfmtPosUvColor4B } from '../../cocos/2d/renderer/vertex-format';
import { Material, Texture2D } from '../../cocos/asset/assets';
import { CCObject } from '../../cocos/core/data/object';
import { MotionStreak } from '../../cocos/particle-2d';
import { director, Node } from '../../exports/base';
import { mockEnv } from '../utils/mock-cc-env';
import { makeAtlasImage } from './atlas-image';

const batcher = new Batcher2D(director.root!);

beforeAll(() => {
    jest.spyOn(director.root!, 'batcher2D', 'get').mockReturnValue(batcher);
});

afterAll(() => {
    batcher.destroy();
    jest.restoreAllMocks();
});

function withDrawInfo (data: RenderData, run: (info: RenderDrawInfo, attrs: ArrayBuffer) => void): void {
    const env = mockEnv('JSB', true);
    try {
        // 只模拟原生对象的接口，使用实际的共享属性、顶点缓冲和组装逻辑。
        data.accessor.getMeshBuffer(0).initSharedBuffer();
        const attrs = new ArrayBuffer(28);
        const info = new RenderDrawInfo({
            getAttrSharedBufferForJS: () => attrs,
            changeMeshBuffer: jest.fn(),
            setRender2dBufferToNative: jest.fn(),
        } as unknown as NativeRenderDrawInfo);
        Object.assign(data, { _renderDrawInfo: info });
        run(info, attrs);
    } finally {
        env.restore();
        RenderData.remove(data);
    }
}

test.each([false, true])('JSB 只同步变更的属性，保留同长度顶点更新和重绑后的首次写入，RGBA8 = %s', (packed) => {
    const data = new RenderData(packed ? vfmtPosUvColor4B : vfmtPosUvColor);
    const comp = { node: { scene: {}, layer: 3 }, _getRenderScene: () => ({}), getRenderMaterial: () => null } as unknown as Sprite;
    const frame = { getHash: () => 13, getGFXTexture: jest.fn(), getGFXSampler: jest.fn() } as unknown as SpriteFrame;
    withDrawInfo(data, (info, attrs) => {
        const flags = new Uint8Array(attrs);
        const update = (): void => data.updateRenderData(comp, frame);
        const fill = jest.spyOn(info, 'fillRender2dBuffer');
        data.dataLength = 4;
        data.resize(4, 6);
        const material = jest.spyOn(info, 'setMaterial');
        const texture = jest.spyOn(info, 'setTexture');
        const sampler = jest.spyOn(info, 'setSampler');
        const hash = jest.spyOn(info, 'setDataHash');
        update();
        update();
        expect(material).toHaveBeenCalledTimes(1);
        expect(texture).toHaveBeenCalledTimes(1);
        expect(sampler).toHaveBeenCalledTimes(1);
        expect(hash).toHaveBeenCalledTimes(1);

        // 模拟原生合批器消费顶点标记，属性刷新不能让它再次变脏。
        flags[AttrUInt8ArrayView.VertDirty] = 0;
        data.passDirty = true;
        update();
        data.textureDirty = true;
        update();
        data.nodeDirty = true;
        update();
        expect(material).toHaveBeenCalledTimes(2);
        expect(frame.getGFXTexture).toHaveBeenCalledTimes(2);
        expect(frame.getGFXSampler).toHaveBeenCalledTimes(2);
        expect(hash).toHaveBeenCalledTimes(4);
        expect(fill).toHaveBeenCalledTimes(1);
        expect(flags[AttrUInt8ArrayView.VertDirty]).toBe(0);

        // Label 排版会在提交前清掉 vertDirty，原地修改的坐标仍要同步。
        data.vertDirty = true;
        Object.assign(data.data[1], { x: 17, y: -2, z: 5 });
        data.vertDirty = false;
        update();
        update();
        const buffer = info.render2dBuffer!;
        const offset = data.floatStride;
        expect(Array.from(buffer.subarray(offset, offset + 3))).toEqual([17, -2, 5]);
        expect(fill).toHaveBeenCalledTimes(2);
        expect(flags[AttrUInt8ArrayView.VertDirty]).toBe(1);

        // 原生 resetDrawInfo 会清零步长并丢弃指针，即使长度相同也要重新绑定并填充。
        flags[AttrUInt8ArrayView.Stride] = 0;
        flags[AttrUInt8ArrayView.VertDirty] = 0;
        data.dataLength = 4;
        update();
        update();
        expect(info.nativeObj.setRender2dBufferToNative).toHaveBeenCalledTimes(2);
        expect(info.render2dBuffer).not.toBe(buffer);
        expect(info.render2dBuffer![offset]).toBe(17);
        expect(fill).toHaveBeenCalledTimes(3);
        expect(flags[AttrUInt8ArrayView.VertDirty]).toBe(1);
    });
});

test('JSB 普通精灵更换材质和同尺寸贴图时保留坐标，同帧修改尺寸时仍然重算', () => {
    const node = new Node();
    const trans = node.addComponent(UITransform);
    const sprite = node.addComponent(Sprite);
    const frames = [0, 1].map(() => {
        const frame = new SpriteFrame();
        const texture = new Texture2D();
        texture.image = makeAtlasImage(32, 32);
        frame.texture = texture;
        frame.packable = false;
        return frame;
    });
    const material = new Material();
    sprite.spriteFrame = frames[0];
    const data = sprite.requestRenderData();
    const assembler = sprite.getAssembler();
    try {
        withDrawInfo(data, (info) => {
            data.dataLength = 4;
            data.resize(4, 6);
            const fill = jest.spyOn(info, 'fillRender2dBuffer');
            assembler.updateRenderData!(sprite);
            sprite.setSharedMaterial(material, 0);
            assembler.updateRenderData!(sprite);
            expect(info.nativeObj.material).toBe(material);
            sprite.spriteFrame = frames[1];
            assembler.updateRenderData!(sprite);
            expect(data.frame).toBe(frames[1]);
            expect(fill).toHaveBeenCalledTimes(1);

            trans.setContentSize(48, 48);
            sprite.markForUpdateRenderData();
            sprite.setSharedMaterial(null, 0);
            assembler.updateRenderData!(sprite);
            expect(info.render2dBuffer![0]).toBe(-24);
            expect(fill).toHaveBeenCalledTimes(2);
        });
    } finally {
        sprite.setRenderData(null);
        node.destroy();
        material.destroy();
        for (const frame of frames) {
            frame.texture.destroy();
            frame.destroy();
        }
        CCObject._deferredDestroy();
    }
});

test('JSB 拖尾只写世界坐标，过期点不会计入有效顶点', () => {
    const node = new Node();
    const streak = node.addComponent(MotionStreak);
    const texture = new Texture2D();
    streak.texture = texture;
    streak.fadeTime = 0.1;
    const assembler = streak.getAssembler();
    const data = streak.requestRenderData();
    Object.assign(node, { _getFinalOpacity: () => 1 });
    try {
        withDrawInfo(data, (info, attrs) => {
            jest.spyOn(streak, 'requestRenderData').mockReturnValueOnce(data);
            const counts = new Uint32Array(attrs, 8);
            const fill = jest.spyOn(info, 'fillRender2dBuffer');
            assembler.createData!(streak);
            streak.reset();
            for (let i = 0; i < 20; ++i) {
                node.setPosition(i * 10, 0, 0);
                assembler.update!(streak, 1 / 60);
                expect(counts[AttrUInt32ArrayView.VBCount]).toBe(data.vertexCount);
                expect(counts[AttrUInt32ArrayView.IBCount]).toBe(data.indexCount);
            }
            expect(data.vertexCount).toBeGreaterThan(0);
            expect(data.vertexCount).toBeLessThan(data.dataLength);
            expect(data.chunk.vb[0]).toBeCloseTo(data.data[0].x);
            expect(info.isVertexPositionInWorld).toBe(true);
            expect(info.nativeObj.setRender2dBufferToNative).not.toHaveBeenCalled();
            expect(fill).not.toHaveBeenCalled();
        });
    } finally {
        streak.setRenderData(null);
        node.destroy();
        texture.destroy();
        CCObject._deferredDestroy();
    }
});
