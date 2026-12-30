/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

import { MeshRenderer } from '../../3d/framework/mesh-renderer';
import type { Mesh } from '../../3d/assets/mesh';
import { createMeshPositionReader, getMeshPositionLayout } from '../../3d/assets/mesh-position-reader';
import type { MeshPositionLayout } from '../../3d/assets/mesh-position-reader';
import type { Material } from '../../asset/assets/material';
import { Vec3 } from '../../core';
import { CullMode, PrimitiveMode } from '../../gfx';
import { MobilityMode } from '../../scene-graph/node-enum';
import type { Node } from '../../scene-graph/node';
import type { ProbeBounds, ProbePoint, ProbeSceneSnapshot } from '../light-probe/runtime/types';

export interface StaticSceneDiagnostics {
    meshRenderers: number;
    sourceSubMeshes: number;
    sourceTriangles: number;
    inactiveRenderers: number;
    excludedRenderers: number;
    unsupportedGeometry: number;
    unsupportedMaterials: number;
    approximateMaterials: number;
    degenerateTriangles: number;
}

export interface StaticSceneCapture {
    readonly snapshot: ProbeSceneSnapshot;
    readonly diagnostics: StaticSceneDiagnostics;
}

export interface SurfaceMaterial {
    readonly albedo: ProbePoint;
    readonly cullMode: CullMode;
    readonly approximate: boolean;
}

interface SurfacePiece {
    readonly positions: Float32Array;
    readonly material: SurfaceMaterial;
}

// Bound main-thread copies. Transport simplification is a separate Worker step.
const triangleLimit = 350_000;
const captureSliceMs = 4;
const captureBatchTriangles = 512;

function readOccluderMaterial (material: Material | null): SurfaceMaterial | null {
    const pass = material?.passes[0];
    if (!pass || pass.depthStencilState?.depthTest === false || pass.depthStencilState?.depthWrite === false
        || pass.defines.USE_ALPHA_TEST || pass.blendState.targets.some((target) => target.blend)) return null;
    return { albedo: [0, 0, 0], cullMode: pass.rasterizerState.cullMode, approximate: false };
}

export function getStaticMesh (renderer: MeshRenderer): Mesh | null {
    const { mesh, node } = renderer;
    // Exclude skinning and renderer subclasses without pulling optional engine modules into this feature.
    if (!mesh || renderer.constructor !== MeshRenderer || node.mobility !== MobilityMode.Static
        || mesh.struct.dynamic || mesh.struct.morph) return null;
    return mesh;
}

export function getTrianglePositionLayout (mesh: Mesh, primitive: Mesh.IStruct['primitives'][number]): MeshPositionLayout | null {
    return primitive.primitiveMode === PrimitiveMode.TRIANGLE_LIST ? getMeshPositionLayout(mesh, primitive) : null;
}

/* eslint-disable no-await-in-loop -- Yield bounded main-thread slices while sequentially copying geometry. */
export async function captureStaticScene (
    root: Node,
    lightDomain: ProbeBounds,
    interrupted: () => boolean,
    include: (renderer: MeshRenderer) => boolean,
    surface?: (material: Material | null) => SurfaceMaterial | null,
    onPiece?: (renderer: MeshRenderer, triangleEnd: number) => void,
): Promise<StaticSceneCapture> {
    const diagnostics: StaticSceneDiagnostics = {
        meshRenderers: 0,
        sourceSubMeshes: 0,
        sourceTriangles: 0,
        inactiveRenderers: 0,
        excludedRenderers: 0,
        unsupportedGeometry: 0,
        unsupportedMaterials: 0,
        approximateMaterials: 0,
        degenerateTriangles: 0,
    };
    const pieces: SurfacePiece[] = [];
    let areaSum = 0;
    let reflectedArea = 0;
    const vertex = new Vec3();
    const materialCache = new Map<Material | null, SurfaceMaterial | null>();
    let sliceDeadline = performance.now() + captureSliceMs;
    const checkInterrupted = (): void => {
        if (interrupted()) throw new Error('Static scene capture was cancelled.');
    };
    const yieldSlice = async (): Promise<void> => {
        await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
        checkInterrupted();
        sliceDeadline = performance.now() + captureSliceMs;
    };

    checkInterrupted();
    for (const renderer of root.getComponentsInChildren(MeshRenderer)) {
        if (performance.now() >= sliceDeadline) await yieldSlice();
        ++diagnostics.meshRenderers;
        if (!renderer.enabledInHierarchy) {
            ++diagnostics.inactiveRenderers;
            continue;
        }
        const mesh = include(renderer) ? getStaticMesh(renderer) : null;
        if (!mesh) {
            ++diagnostics.excludedRenderers;
            continue;
        }
        const meshData = mesh.data;
        if (!meshData.byteLength) {
            ++diagnostics.unsupportedGeometry;
            continue;
        }

        const world = renderer.node.worldMatrix.clone();
        const determinant = world.determinant();
        if (!Number.isFinite(determinant) || determinant === 0) {
            ++diagnostics.unsupportedGeometry;
            continue;
        }
        for (const [slot, primitive] of mesh.struct.primitives.entries()) {
            if (performance.now() >= sliceDeadline) await yieldSlice();
            const layout = getTrianglePositionLayout(mesh, primitive);
            if (!layout) {
                ++diagnostics.unsupportedGeometry;
                continue;
            }

            const renderMaterial = renderer.getRenderMaterial(slot) ?? null;
            if (!materialCache.has(renderMaterial)) {
                const material = surface ? surface(renderMaterial) : readOccluderMaterial(renderMaterial);
                materialCache.set(renderMaterial, material);
            }
            const material = materialCache.get(renderMaterial);
            if (!material) {
                ++diagnostics.unsupportedMaterials;
                continue;
            }
            if (material.approximate) ++diagnostics.approximateMaterials;

            const vertexCount = layout.count;
            if (!vertexCount) {
                ++diagnostics.unsupportedGeometry;
                continue;
            }
            let readPosition: ReturnType<typeof createMeshPositionReader>;
            let indices: Uint8Array | Uint16Array | Uint32Array | null;
            try {
                readPosition = createMeshPositionReader(meshData.buffer, layout);
                indices = mesh.readIndices(slot);
            } catch {
                ++diagnostics.unsupportedGeometry;
                continue;
            }

            const triangleCount = Math.floor((indices?.length ?? vertexCount) / 3);
            if (diagnostics.sourceTriangles + triangleCount > triangleLimit) {
                throw new Error(`The scene exceeds the ${triangleLimit} triangle capture limit. `
                    + 'Narrow the capture root or exclude meshes from capture.');
            }
            const triangles = new Float32Array(triangleCount * 9);
            const reverse = (determinant < 0) !== (material.cullMode === CullMode.FRONT);
            let next = 0;
            let surfaceArea = 0;
            for (let first = 0; first < triangleCount * 3; first += 3) {
                if (first % (captureBatchTriangles * 3) === 0 && performance.now() >= sliceDeadline) await yieldSlice();
                let valid = true;
                for (let corner = 0; corner < 3; ++corner) {
                    const relative = reverse && corner > 0 ? 3 - corner : corner;
                    const index = indices ? indices[first + relative] : first + relative;
                    if (index >= vertexCount) {
                        valid = false;
                        break;
                    }
                    readPosition(index, vertex);
                    Vec3.transformAffine(vertex, vertex, world);
                    const start = next + corner * 3;
                    triangles[start] = vertex.x;
                    triangles[start + 1] = vertex.y;
                    triangles[start + 2] = vertex.z;
                    valid = valid && Number.isFinite(triangles[start]) && Number.isFinite(triangles[start + 1])
                        && Number.isFinite(triangles[start + 2]);
                }

                const ax = triangles[next + 3] - triangles[next];
                const ay = triangles[next + 4] - triangles[next + 1];
                const az = triangles[next + 5] - triangles[next + 2];
                const bx = triangles[next + 6] - triangles[next];
                const by = triangles[next + 7] - triangles[next + 1];
                const bz = triangles[next + 8] - triangles[next + 2];
                // Reuse the degeneracy test. Twice the area is sufficient for a weighted mean.
                const area = valid ? Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) : 0;
                if (area <= 1e-12) {
                    ++diagnostics.degenerateTriangles;
                    continue;
                }
                surfaceArea += area;
                next += 9;
            }
            if (!next) continue;
            if (surface) {
                const [r, g, b] = material.albedo;
                areaSum += surfaceArea;
                reflectedArea += surfaceArea * (0.2126 * r + 0.7152 * g + 0.0722 * b);
            }
            ++diagnostics.sourceSubMeshes;
            diagnostics.sourceTriangles += next / 9;
            onPiece?.(renderer, diagnostics.sourceTriangles);
            pieces.push({ positions: triangles.subarray(0, next), material });
        }
    }

    const positions = new Float32Array(diagnostics.sourceTriangles * 9);
    const albedos = new Float32Array(diagnostics.sourceTriangles * 3);
    const twoSided = new Uint8Array(diagnostics.sourceTriangles);
    let triangle = 0;
    for (const piece of pieces) {
        const count = piece.positions.length / 9;
        for (let first = 0; first < count; first += captureBatchTriangles) {
            if (performance.now() >= sliceDeadline) await yieldSlice();
            const end = Math.min(first + captureBatchTriangles, count);
            const next = triangle + end - first;
            positions.set(piece.positions.subarray(first * 9, end * 9), triangle * 9);
            if (piece.material.cullMode === CullMode.NONE) twoSided.fill(1, triangle, next);
            if (surface) {
                for (; triangle < next; ++triangle) albedos.set(piece.material.albedo, triangle * 3);
            } else triangle = next;
        }
    }
    checkInterrupted();
    const diffuseReflectance = areaSum > 0 ? reflectedArea / areaSum : undefined;
    return { snapshot: { positions, albedos, twoSided, lightDomain, diffuseReflectance }, diagnostics };
}
/* eslint-enable no-await-in-loop */
