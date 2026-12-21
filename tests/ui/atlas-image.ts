import { ImageAsset } from '../../cocos/asset/assets';

// 空纹理没有可供合图的像素，排版测试也需要提供尺寸匹配的原图。
export function makeAtlasImage (width: number, height: number): ImageAsset {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return new ImageAsset(canvas);
}
