import type { PointLight } from '../../../3d/lights/point-light-component';
import type { ProbeBounds, ProbeSceneSnapshot } from '../../../gi/light-probe/runtime/types';
import type { Node } from '../../../scene-graph/node';
import type { Scene } from '../../../scene-graph/scene';
import type { GeometryPointShadowField, PointShadowBounds } from './field-types';

export type { GeometryPointShadowField } from './field-types';

// Preserve the public unsupported-backend result without importing the Web shadow Worker.
export function prepareGeometryPointShadowField (
    scene: Scene,
    source: Node,
    bounds: PointShadowBounds,
    cancelled: () => boolean,
): Promise<GeometryPointShadowField | null> {
    return Promise.resolve(null);
}

export function trackPointLight (light: PointLight): undefined { return undefined; }

// Only referenced by the legacy Web branch of the controller. Fail fast if a native caller bypasses its guard.
export function capturePointShadowScene (root: Node, domain: ProbeBounds, cancelled: () => boolean): never {
    throw new Error('Point shadow capture requires a Web Worker.');
}

export function createPointShadowField (
    scene: Scene,
    acquire: () => ProbeSceneSnapshot | Promise<ProbeSceneSnapshot>,
    bounds?: PointShadowBounds,
    workerPath?: string,
    changed?: (result: GeometryPointShadowField['result']) => void,
): never {
    throw new Error('Point shadow fields require a Web Worker.');
}
