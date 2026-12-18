import { MeshRenderer } from '../../../3d/framework/mesh-renderer';
import { geometry, Vec3 } from '../../../core';
import { AttributeName } from '../../../gfx';
import { MobilityMode } from '../../../scene-graph/node-enum';
import type { Scene } from '../../../scene-graph/scene';
import { PROBE_SURFACE_GRID_SIZE as gridSize } from '../../light-probe/receivers/settings';
import {
    getCoarsePlanePoints, getNeuralReceiverBox, getNeuralSurfacePlane, makeNeuralBoxSamples, makeNeuralSurfaceSamples,
} from '../../light-probe/receivers/shape';
import type { ProbePlanarSite, ProbeSurfaceCacheSites } from './types';
import type { ProbePoint } from '../../light-probe/runtime/types';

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
            const edgeU = Vec3.subtract(new Vec3(), points[gridSize - 1], points[0]);
            const edgeV = Vec3.subtract(new Vec3(), points[points.length - gridSize], points[0]);
            const area = Vec3.cross(new Vec3(), edgeU, edgeV).length();
            if (!(area > 0) || area < minimumPlanarArea) continue;
            const site = (value: Readonly<Vec3>): ProbePlanarSite => [...point(value), ...point(normal)];
            fine.push(...points.map(site));
            coarse.push(...getCoarsePlanePoints(points).map(site));
            continue;
        }
        const vertices = mesh.readAttribute(0, AttributeName.ATTR_POSITION);
        const box = vertices && getNeuralReceiverBox(bounds, vertices, normals);
        const samples = box && makeNeuralBoxSamples(box, matrix);
        if (samples) boxes.push(...samples.points.map(point));
    }
    return { boxes, fine, coarse };
}
