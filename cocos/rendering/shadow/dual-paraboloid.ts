import { Mat4 } from '../../core';
import { API, Device } from '../../gfx';
import { Light, LightType } from '../../render-scene/scene/light';
import { SphereLight } from '../../render-scene/scene/sphere-light';
import { PointLight } from '../../render-scene/scene/point-light';
import { UBOShadowEnum, supportsR32FloatTexture } from '../define';

export type OmniLight = SphereLight | PointLight;

export function isOmniLight (light: Light): light is OmniLight {
    return light.type === LightType.SPHERE || light.type === LightType.POINT;
}

const view = new Mat4();

/** 左右半球共用一张 2W×H 纹理；w 分量保存当前投射半球编号。 */
/**
 * @en Update the omni light shadow UBO data.
 * @zh 更新全向光阴影 UBO 数据。
 * @param data The UBO data array to be filled.
 * @param light The omni light (sphere or point light) to update.
 * @param hemisphere The hemisphere index (0 for front, 1 for back) currently being rendered.
 * @param width The width of the single-hemisphere shadow map.
 * @param height The height of the shadow map.
 * @param device The GFX device used to query texture format support.
 */
export function updateOmniLightShadowUBO (
    data: Float32Array,
    light: OmniLight,
    hemisphere: number,
    width: number,
    height: number,
    device: Device,
): void {
    Mat4.identity(view);
    view.m12 = -light.position.x;
    view.m13 = -light.position.y;
    view.m14 = -light.position.z;
    Mat4.toArray(data, view, UBOShadowEnum.MAT_LIGHT_VIEW_OFFSET);
    Mat4.toArray(data, view, UBOShadowEnum.MAT_LIGHT_VIEW_PROJ_OFFSET);
    const range = Math.max(light.range, 0.0001);
    data.set([0.0001, range, 0, 0], UBOShadowEnum.SHADOW_NEAR_FAR_LINEAR_SATURATION_INFO_OFFSET);
    data.set([width * 2, height, light.shadowPcf, light.shadowBias], UBOShadowEnum.SHADOW_WIDTH_HEIGHT_PCF_BIAS_INFO_OFFSET);
    data.set(
        [light.type, supportsR32FloatTexture(device) ? 0 : 1, light.shadowNormalBias, hemisphere],
        UBOShadowEnum.SHADOW_LIGHT_PACKING_NBIAS_LEVEL_INFO_OFFSET,
    );
    data.set([device.capabilities.clipSpaceSignY, 1 / range, 0.5 / width, 1 / height], UBOShadowEnum.SHADOW_PROJ_INFO_OFFSET);
}
