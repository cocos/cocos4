import { MeshRenderer } from '../../../3d/framework/mesh-renderer';
import { geometry, Vec3 } from '../../../core';
import { AttributeName } from '../../../gfx';
import { getNeuralReceiverBox, makeNeuralBoxSamples } from '../../../render-scene/scene/neural-box-sh';
import { getNeuralSurfacePlane, makeNeuralSurfaceSamples } from '../../../render-scene/scene/neural-surface-sh';
import { MobilityMode } from '../../../scene-graph/node-enum';
import type { Scene } from '../../../scene-graph/scene';
import type { ProbePlanarSite, ProbeSurfaceCacheSites } from './geometry-guide-client';
import type { ProbePoint } from './types';

const point = ({ x, y, z }: Readonly<Vec3>): ProbePoint => [x, y, z];

/** Use the same shape recognition and world-space sampling as runtime surface receivers. */
export function collectProbeSurfaceCacheSites (scene: Scene, min: Vec3, max: Vec3): ProbeSurfaceCacheSites {
    const boxes: ProbePoint[] = [];
    const fine: ProbePlanarSite[] = [];
    const coarse: ProbePlanarSite[] = [];
    const bounds = new geometry.AABB();
    const center = new Vec3();
    const minimumPlanarArea = (Vec3.distance(min, max) * 0.02) ** 2;
    for (const renderer of scene.getComponentsInChildren(MeshRenderer)) {
        const { mesh, node, model } = renderer;
        if (!renderer.enabledInHierarchy || node.mobility !== MobilityMode.Static || mesh?.struct.primitives.length !== 1
            || model?.isDynamicBatching || model?.allowNeuralProbe === false) continue;
        const { minPosition, maxPosition } = mesh.struct;
        if (!minPosition || !maxPosition) continue;
        geometry.AABB.fromPoints(bounds, minPosition, maxPosition);
        const matrix = node.worldMatrix;
        Vec3.transformMat4(center, bounds.center, matrix);
        if (center.x < min.x || center.y < min.y || center.z < min.z
            || center.x > max.x || center.y > max.y || center.z > max.z) continue;
        const normals = mesh.readAttribute(0, AttributeName.ATTR_NORMAL);
        if (!normals) continue;
        const plane = getNeuralSurfacePlane(bounds, normals);
        if (plane) {
            const samples = makeNeuralSurfaceSamples(plane, matrix);
            if (!samples) continue;
            const { points, normal } = samples;
            const edgeU = Vec3.subtract(new Vec3(), points[3], points[0]);
            const edgeV = Vec3.subtract(new Vec3(), points[12], points[0]);
            const area = Vec3.cross(new Vec3(), edgeU, edgeV).length();
            if (!(area > 0) || area < minimumPlanarArea) continue;
            const site = (value: Vec3): ProbePlanarSite => [...point(value), ...point(normal)];
            fine.push(...points.map(site));
            coarse.push(...[points[0], points[3], points[12], points[15], Vec3.lerp(new Vec3(), points[0], points[15], 0.5)].map(site));
            continue;
        }
        const vertices = mesh.readAttribute(0, AttributeName.ATTR_POSITION);
        const box = vertices && getNeuralReceiverBox(bounds, vertices, normals);
        const samples = box && makeNeuralBoxSamples(box, matrix);
        if (samples) boxes.push(...samples.points.map(point));
    }
    return { boxes, fine, coarse };
}
