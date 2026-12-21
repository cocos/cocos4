import { SpriteFrame } from '../../cocos/2d';
import { Atlas, DynamicAtlasTexture } from '../../cocos/2d/utils/dynamic-atlas/atlas';
import { dynamicAtlasManager as manager } from '../../cocos/2d/utils/dynamic-atlas/atlas-manager';
import { ImageAsset, Texture2D } from '../../cocos/asset/assets';
import { API, deviceManager, Format, Texture } from '../../cocos/gfx';
import { WebGLDevice } from '../../cocos/gfx/webgl/webgl-device';
import { WebGL2Device } from '../../cocos/gfx/webgl2/webgl2-device';
import { makeAtlasImage } from './atlas-image';

// 使用真实的合图和设备代码，只替换上下文和底层纹理句柄。
class WebGLAtlasFixture {
    public readonly atlas = new Atlas(66, 66);
    public readonly frame = new SpriteFrame();
    public readonly insert = (): ReturnType<Atlas['insertSpriteFrame']> => this.atlas.insertSpriteFrame(this.frame);
    public readonly target: number;
    public readonly previous: WebGLFramebuffer;
    public readonly upload: jest.SpyInstance<void, Parameters<WebGLDevice['copyTexImagesToTexture']>>;
    public readonly buffers: jest.SpyInstance<void, Parameters<WebGLDevice['copyBuffersToTexture']>>;
    public readonly gl = {
        TEXTURE_2D: 0x0DE1,
        FRAMEBUFFER: 0x8D40,
        READ_FRAMEBUFFER: 0x8CA8,
        COLOR_ATTACHMENT0: 0x8CE0,
        FRAMEBUFFER_COMPLETE: 0x8CD5,
        NO_ERROR: 0,
        createFramebuffer: jest.fn((): WebGLFramebuffer | null => ({})),
        bindFramebuffer: jest.fn(),
        framebufferTexture2D: jest.fn(),
        checkFramebufferStatus: jest.fn(() => 0x8CD5),
        bindTexture: jest.fn(),
        copyTexSubImage2D: jest.fn(),
        getError: jest.fn(() => 0),
    };

    constructor (api: API, image = makeAtlasImage(8, 15), reset = false) {
        const texture = new Texture2D();
        texture.image = image;
        if (reset) texture.reset({ width: 8, height: 15 });
        this.frame.texture = texture;

        const { gl } = this;
        const cache = { glFramebuffer: { name: '绘制' }, glReadFramebuffer: { name: '读取' }, texUnit: 0, glTexUnits: [{ glTexture: null }] };
        const device = api === API.WEBGL ? new WebGLDevice() : new WebGL2Device();
        Object.assign(device, { _context: gl, _swapchain: { stateCache: cache }, _gfxAPI: api });
        const makeTexture = (): Texture => ({
            width: 8, height: 15, gpuTexture: { glTarget: gl.TEXTURE_2D, glTexture: {}, format: Format.RGBA8 },
        } as unknown as Texture);
        jest.spyOn(texture, 'getGFXTexture').mockReturnValue(makeTexture());
        jest.spyOn(DynamicAtlasTexture.prototype, 'getGFXTexture').mockReturnValue(makeTexture());
        jest.spyOn(deviceManager, 'gfxDevice', 'get').mockReturnValue(device);
        this.upload = jest.spyOn(device, 'copyTexImagesToTexture').mockImplementation(() => {});
        this.buffers = jest.spyOn(device, 'copyBuffersToTexture').mockImplementation(() => {});
        this.target = api === API.WEBGL ? gl.FRAMEBUFFER : gl.READ_FRAMEBUFFER;
        this.previous = api === API.WEBGL ? cache.glFramebuffer : cache.glReadFramebuffer;
    }
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe.each([API.WEBGL, API.WEBGL2])('动态图集 WebGL 后端 %i', (api) => {
    test('复制成功时只在整张图完成后检查一次错误', () => {
        const { gl, insert, upload, target, previous } = new WebGLAtlasFixture(api);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(gl.checkFramebufferStatus).toHaveBeenCalledWith(target);
        expect(gl.copyTexSubImage2D).toHaveBeenCalledTimes(9);
        expect(gl.getError).toHaveBeenCalledTimes(1);
        expect(upload).not.toHaveBeenCalled();
        expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(target, previous);
    });

    test.each(['帧缓冲不完整', '中心复制报错', '运行时抛出异常', '解绑异常'])('%s时恢复绑定并重传全部像素', (failure) => {
        const { gl, upload, insert, target, previous } = new WebGLAtlasFixture(api);
        if (failure === '帧缓冲不完整') gl.checkFramebufferStatus.mockReturnValue(0x8CD6);
        if (failure === '中心复制报错') {
            gl.copyTexSubImage2D.mockImplementation(() => {
                if (gl.copyTexSubImage2D.mock.calls.length === 9) gl.getError.mockReturnValueOnce(0x0501);
            });
        }
        if (failure === '运行时抛出异常') gl.copyTexSubImage2D.mockImplementationOnce(() => { throw Error('复制失败'); });
        if (failure === '解绑异常') {
            gl.framebufferTexture2D.mockImplementation((_, __, ___, texture) => {
                if (!texture) throw Error('解绑失败');
            });
        }
        upload.mockImplementation((images, _, regions) => {
            expect(gl.framebufferTexture2D).toHaveBeenLastCalledWith(target, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
            expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(target, previous);
            expect(images).toHaveLength(9);
            expect(regions).toHaveLength(9);
            expect(regions[8].texExtent).toMatchObject({ width: 8, height: 15 });
            expect(regions[8].texOffset).toMatchObject({ x: 2, y: 2 });
        });
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        if (failure === '帧缓冲不完整') expect(gl.copyTexSubImage2D).not.toHaveBeenCalled();
        expect(upload).toHaveBeenCalledTimes(1);
    });

    test('RGBA8 内存图片回退时使用缓冲区接口', () => {
        const image = new ImageAsset({ width: 8, height: 15, _compressed: false, format: Format.RGBA8, _data: new Uint8Array(8 * 15 * 4) });
        const { gl, insert, buffers, upload } = new WebGLAtlasFixture(api, image);
        gl.createFramebuffer.mockReturnValue(null);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(buffers).toHaveBeenCalledTimes(1);
        expect(upload).not.toHaveBeenCalled();
    });

    test('重置后尚未上传的纹理不能作为复制源', () => {
        const { gl, insert, upload } = new WebGLAtlasFixture(api, makeAtlasImage(8, 15), true);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(gl.copyTexSubImage2D).not.toHaveBeenCalled();
        expect(upload).toHaveBeenCalledTimes(1);
    });

    test.each(['上报错误', '抛出异常'])('原图重传也%s时不登记帧，空位保持完整', (failure) => {
        const { atlas, gl, insert, upload } = new WebGLAtlasFixture(api);
        gl.createFramebuffer.mockReturnValue(null);
        if (failure === '上报错误') gl.getError.mockReturnValueOnce(0x0501);
        else upload.mockImplementationOnce(() => { throw Error('上传失败'); });
        expect(insert()).toBeFalsy();
        expect(atlas.isEmpty()).toBe(true);
        jest.restoreAllMocks();
        const replacement = new SpriteFrame();
        const texture = new Texture2D();
        texture.image = makeAtlasImage(62, 62);
        replacement.texture = texture;
        expect(atlas.insertSpriteFrame(replacement)).toMatchObject({ x: 2, y: 2 });
        atlas.destroy();
    });

    test('OPPO 小游戏直接上传原图，避免无报错的空复制', () => {
        const constants = jest.requireMock('internal:constants');
        const previous = constants.OPPO;
        constants.OPPO = true;
        try {
            const { gl, insert, upload } = new WebGLAtlasFixture(api);
            expect(insert()).toMatchObject({ x: 2, y: 2 });
            expect(gl.createFramebuffer).not.toHaveBeenCalled();
            expect(upload).toHaveBeenCalledTimes(1);
        } finally {
            constants.OPPO = previous;
        }
    });
});

test('缺少图片数据时保留原纹理，数据恢复后可再次合图', () => {
    const enabled = manager.enabled;
    manager.enabled = true;
    try {
        const frame = new SpriteFrame();
        const texture = new Texture2D();
        texture.image = makeAtlasImage(8, 15);
        frame.texture = texture;
        frame.packable = true;
        const image = jest.spyOn(texture, 'image', 'get').mockReturnValue(null);
        manager.packToDynamicAtlas(null, frame);
        expect(frame.texture).toBe(texture);
        expect(frame.original).toBeNull();
        expect(manager.atlasCount).toBe(0);
        image.mockRestore();
        manager.packToDynamicAtlas(null, frame);
        expect(frame.original).not.toBeNull();
    } finally {
        manager.reset();
        manager.enabled = enabled;
    }
});
