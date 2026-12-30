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
import type { GeometryPointShadowField, PointShadowBounds } from './field-types';

export type { GeometryPointShadowField } from './field-types';

const coordinates = ({ x, y, z }: Readonly<Vec3>): ProbePoint => [x, y, z];

function supported (): boolean {
    const api = deviceManager.gfxDevice?.gfxAPI;
    return (api === API.WEBGL2 || api === API.WEBGPU) && supportsGeometryProbeWorker();
}

export async function capturePointShadowScene (
    root: Node,
    lightDomain: ProbeBounds,
    cancelled: () => boolean,
): ReturnType<typeof captureStaticScene> {
    // Capture before selecting a lamp. Keep contiguous runs of (exclusive triangle end, node layer, model mask).
    const casterLayers: number[] = [];
    const include = (renderer: MeshRenderer): boolean => renderer.shadowCastingMode === MeshRenderer.ShadowCastingMode.ON;
    const record = (renderer: MeshRenderer, end: number): void => {
        const layer = renderer.node.layer;
        const flags = renderer.model?.visFlags ?? renderer.visibility;
        const n = casterLayers.length;
        if (n && casterLayers[n - 2] === layer && casterLayers[n - 1] === flags) casterLayers[n - 3] = end;
        else casterLayers.push(end, layer, flags);
    };
    const capture = await captureStaticScene(root, lightDomain, cancelled, include, undefined, record);
    Object.assign(capture.snapshot, { casterLayers });
    return capture;
}

/** Shared by the light component, the manual API and legacy serialized volumes. */
export function createPointShadowField (
    scene: Scene,
    acquire?: () => ProbeSceneSnapshot | Promise<ProbeSceneSnapshot>,
    bounds?: PointShadowBounds,
    workerPath?: string,
    changed?: (result: GeometryPointShadowField['result']) => void,
): GeometryPointShadowField {
    let disposed = false;
    let result: GeometryPointShadowField['result'] = null;
    const capture = acquire ?? (async (cancelled: () => boolean, [x, y, z]: ProbePoint, range: number): Promise<ProbeSceneSnapshot> => {
        const { snapshot } = await capturePointShadowScene(scene, {
            min: [x - range, y - range, z - range], max: [x + range, y + range, z + range],
        }, cancelled);
        return snapshot;
    });
    const solver = createPointShadowSolver(capture, (pose, milliseconds) => {
        publishPointShadow(scene, entry, !!pose);
        result = pose ? { position: pose.position, milliseconds } : null;
        changed?.(result);
    }, workerPath, acquire || bounds || workerPath ? undefined : scene);
    const entry = { bounds, solver, visibility: 0 };
    return {
        get available (): boolean { return solver.available; },
        get result (): GeometryPointShadowField['result'] { return result; },
        setLight (light): void {
            if (disposed) return;
            if (!light?.enabledInHierarchy || light.node.scene !== scene || light.baked || light.visibility === 0 || !(light.range > 0)) {
                solver.setLight(null);
                return;
            }
            entry.visibility = light.visibility;
            const { x, y, z } = light.node.worldPosition;
            const pose = solver.wantedPose;
            if (pose && pose.id === light.uuid && pose.owner === light.shadowOwner && pose.range === light.range
                && pose.visibility === light.visibility && x === pose.position[0] && y === pose.position[1] && z === pose.position[2]) return;
            solver.setLight({ id: light.uuid, owner: light.shadowOwner, position: [x, y, z], range: light.range, visibility: light.visibility });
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
            field = createPointShadowField(current);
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
