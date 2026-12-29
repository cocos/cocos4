import { MeshRenderer } from '../../../3d/framework/mesh-renderer';
import type { PointLight } from '../../../3d/lights/point-light-component';
import type { Vec3 } from '../../../core';
import { director, Director } from '../../../game/director';
import { API, deviceManager } from '../../../gfx';
import { captureStaticScene } from '../../../gi/geometry/static-scene';
import type { ProbeBounds, ProbePoint, ProbeSceneSnapshot } from '../../../gi/light-probe/runtime/types';
import { supportsGeometryProbeWorker } from '../../../gi/light-probe/runtime/probe-worker';
import type { Node } from '../../../scene-graph/node';
import type { Scene } from '../../../scene-graph/scene';
import { createPointShadowSolver } from './point-shadow';
import { publishPointShadow } from './receiver';
import type { PointShadowBounds } from './receiver';

/** A direct point-light shadow field prepared from static opaque meshes with Cast Shadow enabled. @experimental */
export interface GeometryPointShadowField {
    readonly available: boolean;
    readonly result: { readonly position: readonly number[]; readonly milliseconds: number } | null;
    setLight(light: PointLight | null): void;
    dispose(): void;
}

const coordinates = ({ x, y, z }: Readonly<Vec3>): ProbePoint => [x, y, z];

function supported (): boolean {
    const api = deviceManager.gfxDevice?.gfxAPI;
    return (api === API.WEBGL2 || api === API.WEBGPU) && supportsGeometryProbeWorker();
}

export function capturePointShadowScene (root: Node, lightDomain: ProbeBounds, cancelled: () => boolean): ReturnType<typeof captureStaticScene> {
    return captureStaticScene(root, lightDomain, cancelled, (renderer) => renderer.shadowCastingMode === MeshRenderer.ShadowCastingMode.ON);
}

/** Shared by the light component, the manual API and legacy serialized volumes. */
export function createPointShadowField (
    scene: Scene,
    acquire: () => ProbeSceneSnapshot | Promise<ProbeSceneSnapshot>,
    bounds?: PointShadowBounds,
    workerPath?: string,
    changed?: (result: GeometryPointShadowField['result']) => void,
): GeometryPointShadowField {
    let disposed = false;
    let result: GeometryPointShadowField['result'] = null;
    const solver = createPointShadowSolver(acquire, (pose, milliseconds) => {
        publishPointShadow(scene, entry, !!pose);
        result = pose ? { position: pose.position, milliseconds } : null;
        changed?.(result);
    }, workerPath);
    const entry = { bounds, solver };
    return {
        get available (): boolean { return solver.available; },
        get result (): GeometryPointShadowField['result'] { return result; },
        setLight (light): void {
            if (disposed) return;
            if (!light?.enabledInHierarchy || light.node.scene !== scene || light.baked || light.visibility === 0 || !(light.range > 0)) {
                solver.setLight(null);
                return;
            }
            const { x, y, z } = light.node.worldPosition;
            const pose = solver.wantedPose;
            if (pose && pose.id === light.uuid && pose.range === light.range
                && x === pose.position[0] && y === pose.position[1] && z === pose.position[2]) return;
            solver.setLight({ id: light.uuid, position: [x, y, z], range: light.range });
        },
        dispose (): void {
            if (disposed) return;
            disposed = true;
            publishPointShadow(scene, entry, false);
            result = null;
            solver.dispose();
        },
    };
}

/** Explicit bounds and caster root for games that manage the light selection themselves. @experimental */
export async function prepareGeometryPointShadowField (
    scene: Scene,
    source: Node,
    bounds: PointShadowBounds,
    cancelled: () => boolean,
): Promise<GeometryPointShadowField | null> {
    if (!supported()) return null;
    const interrupted = (): boolean => cancelled() || (source !== scene && source.scene !== scene);
    const { snapshot } = await capturePointShadowScene(source, { min: coordinates(bounds.min), max: coordinates(bounds.max) }, interrupted);
    if (interrupted() || !snapshot.positions.length) return null;
    return createPointShadowField(scene, () => snapshot, bounds);
}

/** Capture once after scene activation. Use the actual light position for every subsequent depth tile. */
export function trackPointLight (light: PointLight): (() => void) | undefined {
    if (!supported()) return undefined;
    let scene: Scene | null = null;
    let field: GeometryPointShadowField | undefined;
    const update = (): void => {
        const current = light.node.scene;
        if (scene !== current) {
            field?.dispose();
            field = undefined;
            scene = current;
        }
        if (!current) return;
        if (!field) {
            if (light.baked || !light.visibility || !(light.range > 0)) return;
            field = createPointShadowField(current, async () => {
                const { x, y, z } = light.node.worldPosition;
                const r = light.range;
                // The domain sets BVH bias only. Casters and receivers are not clipped to the starting range.
                const { snapshot } = await capturePointShadowScene(current, {
                    min: [x - r, y - r, z - r], max: [x + r, y + r, z + r],
                }, () => scene !== current);
                return snapshot;
            });
        }
        field.setLight(light);
    };
    director.on(Director.EVENT_BEFORE_DRAW, update);
    return (): void => {
        director.off(Director.EVENT_BEFORE_DRAW, update);
        scene = null;
        field?.dispose();
    };
}
