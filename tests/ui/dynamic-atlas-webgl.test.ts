import { SpriteFrame } from '../../cocos/2d';
import { Atlas, DynamicAtlasTexture } from '../../cocos/2d/utils/dynamic-atlas/atlas';
import { ImageAsset, Texture2D } from '../../cocos/asset/assets';
import { API, deviceManager, Format, Texture } from '../../cocos/gfx';
import { WebGLDevice } from '../../cocos/gfx/webgl/webgl-device';
import { WebGL2Device } from '../../cocos/gfx/webgl2/webgl2-device';
import { makeAtlasImage } from './atlas-image';

function makeImage (): ImageAsset {
    const image = document.createElement('img');
    image.width = 8;
    image.height = 15;
    return new ImageAsset(image);
}

function makeBuffer (bytes: number): ImageAsset {
    return new ImageAsset({ width: 8, height: 15, _compressed: false, format: Format.RGBA8, _data: new Uint8Array(bytes) });
}

// 走实际的图集与设备代码，只替换底层图形接口。
function setup (api: API, image = makeImage(), prepare?: (texture: Texture2D) => void) {
    const atlas = new Atlas(66, 66);
    const frame = new SpriteFrame();
    const texture = new Texture2D();
    texture.image = image;
    prepare?.(texture);
    frame.texture = texture;
    const device = api === API.WEBGL ? new WebGLDevice() : new WebGL2Device();
    const gl = {
        TEXTURE_2D: 0x0DE1, READ_FRAMEBUFFER: 0x8CA8, DRAW_FRAMEBUFFER: 0x8CA9, NO_ERROR: 0,
        FRAMEBUFFER: 0x8D40, COLOR_ATTACHMENT0: 0x8CE0, FRAMEBUFFER_COMPLETE: 0x8CD5,
        createFramebuffer: jest.fn(() => ({})),
        checkFramebufferStatus: jest.fn(() => 0x8CD5),
        getError: jest.fn(() => 0),
        isContextLost: jest.fn(() => false),
        bindFramebuffer: jest.fn(),
        framebufferTexture2D: jest.fn(),
        bindTexture: jest.fn(),
        copyTexSubImage2D: jest.fn(),
        blitFramebuffer: jest.fn(),
        scissor: jest.fn(),
    };
    const cache = {
        glFramebuffer: { name: '绘制' }, glReadFramebuffer: { name: '读取' }, texUnit: 0, glTexUnits: [{ glTexture: {} }],
        scissorRect: { x: 1, y: 2, width: 3, height: 4 },
    };
    const blitManager = { draw: jest.fn(() => true), srcFramebuffer: {}, dstFramebuffer: {} };
    Object.assign(device, { _context: gl, _swapchain: { stateCache: cache, blitManager }, _gfxAPI: api });
    const handle = (width: number, height: number): Texture => ({
        width, height,
        gpuTexture: { glTarget: gl.TEXTURE_2D, glTexture: {}, format: Format.RGBA8, width, height },
    } as unknown as Texture);
    jest.spyOn(texture, 'getGFXTexture').mockReturnValue(handle(8, 15));
    jest.spyOn(DynamicAtlasTexture.prototype, 'getGFXTexture').mockReturnValue(handle(66, 66));
    jest.spyOn(deviceManager, 'gfxDevice', 'get').mockReturnValue(device);
    const upload = jest.spyOn(device, 'copyTexImagesToTexture').mockImplementation(() => {});
    const buffers = jest.spyOn(device, 'copyBuffersToTexture').mockImplementation(() => {});
    const copy = jest.spyOn(device, 'copyTextureRegions');
    const blit = jest.spyOn(device, 'blitTextureRegions');
    const check = jest.spyOn(device, 'checkTextureUpload');
    const insert = () => atlas.insertSpriteFrame(frame);
    return { atlas, insert, gl, upload, buffers, copy, blit, check, cache };
}

const constants = jest.requireMock('internal:constants');
const { DEBUG, OPPO, VIVO } = constants;

afterEach(() => {
    Object.assign(constants, { DEBUG, OPPO, VIVO });
    jest.restoreAllMocks();
});

describe.each([API.WEBGL, API.WEBGL2])('动态图集 WebGL 后端 %i', (api) => {
    test.each(['OPPO', 'VIVO'])('%s 调试版绕开直接复制，整张图只检查一次写入结果', (platform) => {
        constants.DEBUG = true;
        constants[platform] = true;
        const { insert, copy, upload, blit, gl } = setup(api);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(copy).not.toHaveBeenCalled();
        expect(blit).toHaveBeenCalledTimes(1);
        expect(upload).not.toHaveBeenCalled();
        expect(gl.getError).toHaveBeenCalledTimes(1);
    });

    test.each(['绘制', '原图回退', '缓冲区上传'])('发布版%s时跳过写入检查', (kind) => {
        constants.DEBUG = false;
        constants.VIVO = true;
        const image = kind === '缓冲区上传' ? makeBuffer(8 * 15 * 4) : makeImage();
        const { insert, gl, check, copy, blit, upload, buffers } = setup(api, image);
        if (kind === '原图回退') blit.mockReturnValue(false);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(copy).not.toHaveBeenCalled();
        expect(blit).toHaveBeenCalledTimes(kind === '缓冲区上传' ? 0 : 1);
        expect(upload).toHaveBeenCalledTimes(kind === '原图回退' ? 1 : 0);
        expect(buffers).toHaveBeenCalledTimes(kind === '缓冲区上传' ? 1 : 0);
        expect(check).not.toHaveBeenCalled();
        expect(gl.getError).not.toHaveBeenCalled();
    });

    test('普通图片绘制报错时重新上传原图，所有边缘一起重传', () => {
        constants.VIVO = true;
        const { insert, gl, upload, blit } = setup(api);
        gl.getError.mockReturnValueOnce(0x0501);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(blit).toHaveBeenCalledTimes(1);
        expect(upload).toHaveBeenCalledTimes(1);
        expect(upload.mock.calls[0][2]).toHaveLength(9);
        expect(gl.getError).toHaveBeenCalledTimes(2);
    });

    test('RGBA8 内存图片通过缓冲区上传，防渗色的边缘使用正确的跨距', () => {
        constants.VIVO = true;
        const image = makeBuffer(8 * 15 * 4);
        const { insert, buffers, upload } = setup(api, image);
        buffers.mockImplementation((data, target, regions) => {
            expect(data).toHaveLength(9);
            expect(data[8]).toBe(image.data);
            expect(regions[5]).toMatchObject({ buffOffset: 28, buffStride: 8, texExtent: { width: 1, height: 15 } });
            expect(regions[8]).toMatchObject({ buffOffset: 0, buffStride: 0, texExtent: { width: 8, height: 15 } });
        });
        expect(insert()).toBeTruthy();
        expect(buffers).toHaveBeenCalledTimes(1);
        expect(upload).not.toHaveBeenCalled();
    });

    test('像素不足时不上传，也不占用图集空位', () => {
        constants.OPPO = true;
        const { insert, atlas, buffers } = setup(api, makeBuffer(8 * 15 * 4 - 1));
        expect(insert()).toBeFalsy();
        expect(atlas.isEmpty()).toBe(true);
        expect(buffers).not.toHaveBeenCalled();
    });

    test.each(['画布复用', '单独更新显存'])('%s时仅使用当前纹理，失败时不上传过期原图', (kind) => {
        constants.OPPO = true;
        const image = kind === '画布复用' ? makeAtlasImage(8, 15) : makeImage();
        const { insert, gl, blit, upload, copy, atlas } = setup(api, image, (texture) => {
            if (kind === '单独更新显存') texture.uploadData(new Uint8Array(8 * 15 * 4));
        });
        gl.getError.mockReturnValueOnce(0x0501);
        expect(insert()).toBeFalsy();
        expect(atlas.isEmpty()).toBe(true);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(blit).toHaveBeenCalledTimes(2);
        expect(copy).not.toHaveBeenCalled();
        expect(upload).not.toHaveBeenCalled();
    });

    test.each([
        [true, '上报错误'],
        [true, '抛出异常'],
        [false, '抛出异常'],
    ])('DEBUG=%s 时原图上传%s后保留完整空位，允许重试', (debug, kind) => {
        constants.DEBUG = debug;
        constants.VIVO = true;
        const { insert, atlas, gl, upload, blit } = setup(api);
        blit.mockReturnValue(false);
        if (kind === '上报错误') gl.getError.mockReturnValueOnce(0x0501);
        else upload.mockImplementationOnce(() => { throw Error('模拟上传失败'); });
        expect(insert()).toBeFalsy();
        expect(atlas.isEmpty()).toBe(true);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(upload).toHaveBeenCalledTimes(2);
    });

    test.each([true, false])('DEBUG=%s 时直接复制整张图只在调试版检查一次，复用已合入的帧不再上传', (debug) => {
        constants.DEBUG = debug;
        const { insert, copy, upload, gl, cache } = setup(api);
        const target = api === API.WEBGL ? gl.FRAMEBUFFER : gl.READ_FRAMEBUFFER;
        const previous = api === API.WEBGL ? cache.glFramebuffer : cache.glReadFramebuffer;
        expect(insert()).toBeTruthy();
        expect(insert()).toBeTruthy();
        expect(copy).toHaveBeenCalledTimes(1);
        expect(upload).not.toHaveBeenCalled();
        expect(gl.copyTexSubImage2D).toHaveBeenCalledTimes(9);
        expect(gl.checkFramebufferStatus).toHaveBeenCalledTimes(debug ? 1 : 0);
        if (debug) expect(gl.checkFramebufferStatus).toHaveBeenCalledWith(target);
        expect(gl.getError).toHaveBeenCalledTimes(debug ? 1 : 0);
        expect(gl.isContextLost).toHaveBeenCalledTimes(debug ? 1 : 0);
        expect(gl.framebufferTexture2D).toHaveBeenLastCalledWith(target, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
        expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(target, previous);
    });

    test.each(['帧缓冲不完整', '复制报错', '上下文丢失', '解绑抛异常'])('调试版%s时恢复绑定并重传整张图和边缘', (kind) => {
        constants.DEBUG = true;
        const { insert, gl, cache, upload } = setup(api);
        const target = api === API.WEBGL ? gl.FRAMEBUFFER : gl.READ_FRAMEBUFFER;
        const previous = api === API.WEBGL ? cache.glFramebuffer : cache.glReadFramebuffer;
        if (kind === '帧缓冲不完整') gl.checkFramebufferStatus.mockReturnValueOnce(0x8CD6);
        if (kind === '复制报错') gl.getError.mockReturnValueOnce(0x0501);
        if (kind === '上下文丢失') gl.isContextLost.mockReturnValueOnce(true);
        if (kind === '解绑抛异常') {
            gl.framebufferTexture2D.mockImplementation((_, __, ___, texture) => {
                if (!texture) throw Error('模拟解绑异常');
            });
        }
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(gl.copyTexSubImage2D).toHaveBeenCalledTimes(kind === '帧缓冲不完整' ? 0 : 9);
        expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(target, previous);
        expect(upload).toHaveBeenCalledTimes(1);
        expect(upload.mock.calls[0][2]).toHaveLength(9);
        if (kind === '复制报错') expect(cache.glTexUnits[0].glTexture).toBeNull();
    });

    test('调试版直接复制报错时从显存绘制，不能重传已复用的画布', () => {
        constants.DEBUG = true;
        const { insert, gl, blit, upload } = setup(api, makeAtlasImage(8, 15));
        gl.getError.mockReturnValueOnce(0x0501);
        expect(insert()).toBeTruthy();
        expect(blit).toHaveBeenCalledTimes(1);
        expect(upload).not.toHaveBeenCalled();
    });

    test('调试版直接复制和重传都报错时保留空位，允许重新复制', () => {
        constants.DEBUG = true;
        const { insert, gl, atlas, upload } = setup(api);
        gl.getError.mockReturnValueOnce(0x0501).mockReturnValueOnce(0x0502);
        expect(insert()).toBeFalsy();
        expect(atlas.isEmpty()).toBe(true);
        expect(gl.getError).toHaveBeenCalledTimes(2);
        expect(insert()).toMatchObject({ x: 2, y: 2 });
        expect(upload).toHaveBeenCalledTimes(1);
        expect(gl.bindTexture).toHaveBeenCalledTimes(2);
    });

    test('重建后尚未上传的空纹理不能用作显存复制源', () => {
        const { insert, copy, upload, blit } = setup(api, makeAtlasImage(8, 15), (texture) => texture.reset({ width: 8, height: 15 }));
        expect(insert()).toBeTruthy();
        expect(copy).not.toHaveBeenCalled();
        expect(blit).not.toHaveBeenCalled();
        expect(upload).toHaveBeenCalledTimes(1);
    });
});

test('WebGL 2 绘制异常时恢复裁剪范围和读写帧缓冲', () => {
    constants.VIVO = true;
    const { gl, insert, cache, upload } = setup(API.WEBGL2, makeAtlasImage(8, 15));
    gl.blitFramebuffer.mockImplementationOnce(() => { throw Error('模拟绘制失败'); });
    expect(insert()).toBeFalsy();
    expect(gl.scissor).toHaveBeenLastCalledWith(1, 2, 3, 4);
    expect(gl.bindFramebuffer).toHaveBeenCalledWith(gl.READ_FRAMEBUFFER, cache.glReadFramebuffer);
    expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(gl.DRAW_FRAMEBUFFER, cache.glFramebuffer);
    expect(upload).not.toHaveBeenCalled();
});
