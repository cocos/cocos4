import { JSB, USE_POINT_LIGHT_SHADOW } from 'internal:constants';
import { PointLight } from '../cocos/3d/lights/point-light-component';
import { trackPointLight } from '../cocos/rendering/shadow/point/point-shadow-field';

// Keep the ordinary 3D entry independent of the Worker backend and caster capture.
if (USE_POINT_LIGHT_SHADOW && !JSB) PointLight.trackShadow = trackPointLight;

export { prepareGeometryPointShadowField } from '../cocos/rendering/shadow/point/point-shadow-field';
export type { GeometryPointShadowField } from '../cocos/rendering/shadow/point/point-shadow-field';
