import { Mat4 } from '../../core';
import { API, Device } from '../../gfx';
import { Light, LightType } from '../../render-scene/scene/light';
import { SphereLight } from '../../render-scene/scene/sphere-light';
import { PointLight } from '../../render-scene/scene/point-light';
import { UBOShadowEnum, supportsR32FloatTexture } from '../define';

export type PointsLight = SphereLight | PointLight;

export function isPointsLight (light: Light): light is PointsLight {
    return light.type === LightType.SPHERE || light.type === LightType.POINT;
}

const view = new Mat4();

/** 左右半球共用一张 2W×H 纹理；w 分量保存当前投射半球编号。 */
export function updatePointShadowUBO (
    data: Float32Array,
    light: PointsLight,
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
    data.set([0.0001, Math.max(light.range, 0.0001), 0, 0], UBOShadowEnum.SHADOW_NEAR_FAR_LINEAR_SATURATION_INFO_OFFSET);
    data.set([width * 2, height, light.shadowPcf, light.shadowBias], UBOShadowEnum.SHADOW_WIDTH_HEIGHT_PCF_BIAS_INFO_OFFSET);
    data.set(
        [light.type, supportsR32FloatTexture(device) ? 0 : 1, light.shadowNormalBias, hemisphere],
        UBOShadowEnum.SHADOW_LIGHT_PACKING_NBIAS_NULL_INFO_OFFSET,
    );
    data.set([device.capabilities.clipSpaceSignY, device.capabilities.screenSpaceSignY, 0, 0], UBOShadowEnum.SHADOW_PROJ_INFO_OFFSET);
}
