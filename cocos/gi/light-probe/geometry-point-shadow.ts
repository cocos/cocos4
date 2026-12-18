import type { PointLight } from '../../3d/lights/point-light-component';
import type { Vec3 } from '../../core';
import { API, deviceManager } from '../../gfx';
import type { Node } from '../../scene-graph/node';
import type { Scene } from '../../scene-graph/scene';
import { LightProbesData } from './light-probe';
import { capturePointShadowScene } from './neural-scene';
import { createPointShadowSolver } from './runtime/point-shadow';
import { supportsGeometryProbeWorker } from './runtime/probe-worker';
import type { ProbePoint } from './runtime/types';

/** A direct point-light shadow field prepared from static opaque meshes with Cast Shadow enabled. @experimental */
export interface GeometryPointShadowField {
    readonly available: boolean;
    readonly result: { readonly position: readonly number[]; readonly milliseconds: number } | null;
    setLight(light: PointLight | null): void;
    dispose(): void;
}

const coordinates = ({ x, y, z }: Readonly<Vec3>): ProbePoint => [x, y, z];

/** Prepare an independent direct shadow field. The first active point light starts its Worker. @experimental */
export async function prepareGeometryPointShadowField (
    scene: Scene,
    source: Node,
    bounds: { min: Readonly<Vec3>; max: Readonly<Vec3> },
    cancelled: () => boolean,
): Promise<GeometryPointShadowField | null> {
    const api = deviceManager.gfxDevice?.gfxAPI;
    if (!supportsGeometryProbeWorker() || (api !== API.WEBGL2 && api !== API.WEBGPU)) return null;
    const { min, max } = bounds;
    const interrupted = (): boolean => cancelled() || (source !== scene && source.scene !== scene);
    const { snapshot } = await capturePointShadowScene(source, { min: coordinates(min), max: coordinates(max) }, interrupted);
    if (interrupted() || !snapshot.positions.length) return null;

    const data = new LightProbesData();
    const probeInfo = scene.globals.lightProbeInfo;
    const owner = {};
    let disposed = false;
    let result: GeometryPointShadowField['result'] = null;
    const shadow = createPointShadowSolver(() => snapshot, (pose, milliseconds) => {
        data.runtimePointShadow = pose ? shadow : null;
        result = pose ? { position: pose.position, milliseconds } : null;
    });
    probeInfo.setNeuralProbeField({ owner, id: `${source.uuid}:point-shadow`, priority: 0, data, min, max });

    return {
        get available (): boolean { return shadow.available; },
        get result (): GeometryPointShadowField['result'] { return result; },
        setLight (light): void {
            if (disposed) return;
            if (!light?.enabledInHierarchy || light.node.scene !== scene || light.baked || light.visibility === 0 || !(light.range > 0)) {
                shadow.setLight(null);
                return;
            }
            shadow.setLight({ id: light.uuid, position: coordinates(light.node.worldPosition), range: light.range });
        },
        dispose (): void {
            if (disposed) return;
            disposed = true;
            probeInfo.clearNeuralProbeField(owner);
            shadow.dispose();
        },
    };
}
