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
import { PixelFormat } from '../../asset/assets/asset-enum';
import { Texture2D } from '../../asset/assets/texture-2d';
import type { Material } from '../../asset/assets/material';
import { Mat4, Vec3, Vec4, clamp01, sys } from '../../core';
import { AttributeName, CullMode, Format, FormatInfos, PrimitiveMode } from '../../gfx';
import { MobilityMode } from '../../scene-graph/node-enum';
import type { Node } from '../../scene-graph/node';
import { isNeuralProbeTrainingMaterial } from './neural/material';
import type { ProbeBounds, ProbePoint, ProbeSceneSnapshot } from './neural/types';

export interface NeuralSceneDiagnostics {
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

export interface NeuralSceneCapture {
    readonly snapshot: ProbeSceneSnapshot;
    readonly diagnostics: NeuralSceneDiagnostics;
}

interface SurfaceMaterial {
    readonly albedo: ProbePoint;
    readonly cullMode: CullMode;
    readonly approximate: boolean;
}

interface SurfaceInputs extends SurfaceMaterial {
    readonly metallic: number;
    readonly albedoTexture: unknown;
    readonly pbrTexture: unknown;
    readonly metallicRoughnessTexture: unknown;
}

interface SurfacePiece {
    readonly positions: Float32Array;
    readonly material: SurfaceMaterial;
}

interface TextureAverage {
    readonly albedo: ProbePoint;
    readonly blue: number;
}

interface TrainingPositionLayout {
    readonly format: Format;
    readonly offset: number;
    readonly stride: number;
    readonly count: number;
}

// Bound main-thread copies. Transport simplification is a separate Worker step.
const triangleLimit = 350_000;
const textureSampleSide = 8;
const textureSampleLimit = 64;
const captureSliceMs = 4;
const captureBatchTriangles = 512;

function sampleTexture (texture: Texture2D): TextureAverage | null {
    const image = texture.image;
    const source = image?.data;
    if (!source || image.width <= 0 || image.height <= 0) return null;
    const { width, height, format } = image;
    const rgb = format === PixelFormat.RGB888;
    if (!rgb && format !== PixelFormat.RGBA8888) return null;

    let pixels: Uint8Array | Uint8ClampedArray;
    let sampleWidth = width;
    let sampleHeight = height;
    let stride = rgb ? 3 : 4;
    if (source instanceof Uint8Array || source instanceof Uint8ClampedArray) {
        if (source.length < width * height * stride) return null;
        pixels = source;
    } else {
        // Only downsample already-loaded browser images. Compressed and GPU-only textures use the base tint.
        if (ArrayBuffer.isView(source) || typeof document === 'undefined') return null;
        try {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = textureSampleSide;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            if (!context) return null;
            context.drawImage(source, 0, 0, canvas.width, canvas.height);
            pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
            sampleWidth = sampleHeight = textureSampleSide;
            stride = 4;
        } catch {
            return null;
        }
    }

    const average: ProbePoint = [0, 0, 0];
    let blue = 0;
    for (let y = 0; y < textureSampleSide; ++y) {
        const row = Math.floor((y + 0.5) * sampleHeight / textureSampleSide) * sampleWidth;
        for (let x = 0; x < textureSampleSide; ++x) {
            const offset = (row + Math.floor((x + 0.5) * sampleWidth / textureSampleSide)) * stride;
            blue += pixels[offset + 2] / (255 * textureSampleSide ** 2);
            for (let channel = 0; channel < 3; ++channel) {
                // Match builtin-standard's shader conversion of albedo-map samples.
                average[channel] += (pixels[offset + channel] / 255) ** 2 / (textureSampleSide ** 2);
            }
        }
    }
    return { albedo: average, blue };
}

function readTexture (value: unknown, textures: Map<Texture2D, TextureAverage | null>): TextureAverage | null {
    if (!(value instanceof Texture2D)) return null;
    if (!textures.has(value) && textures.size < textureSampleLimit) textures.set(value, sampleTexture(value));
    return textures.get(value) ?? null;
}

function readSurfaceInputs (material: Material | null): SurfaceInputs | null {
    const pass = material?.passes[0];
    if (!material || !isNeuralProbeTrainingMaterial(material) || !pass
        || pass.blendState.targets.some((target) => target.blend) || pass.defines.USE_ALPHA_TEST) {
        return null;
    }

    const albedoHandle = pass.getHandle('albedo');
    const scaleHandle = pass.getHandle('albedoScaleAndCutoff');
    const pbrHandle = pass.getHandle('pbrParams');
    if (!albedoHandle || !scaleHandle || !pbrHandle) return null;

    // Read the effective uniform values after Material and MaterialInstance overrides and color conversion.
    const color = pass.getUniform(albedoHandle, new Vec4());
    const scale = pass.getUniform(scaleHandle, new Vec4());
    const pbr = pass.getUniform(pbrHandle, new Vec4());
    const metallic = pbr.z;
    const albedo: ProbePoint = [color.x * scale.x, color.y * scale.y, color.z * scale.z];
    if (!albedo.every(Number.isFinite) || !Number.isFinite(metallic)) return null;

    // An opted-in custom pass may sample albedoMap unconditionally. Only infer
    // that convention when the pass has no USE_ALBEDO_MAP switch. Never revive
    // a texture left on a disabled Standard variant.
    const useAlbedoMap = pass.defines.USE_ALBEDO_MAP
        ?? (pass.defines.USE_NEURAL_PROBE_TRAINING === true && !!pass.getHandle('albedoMap'));
    const albedoTexture = useAlbedoMap ? material.getProperty('albedoMap', 0) ?? material.getProperty('mainTexture', 0) : null;
    let approximate = !!(pass.defines.USE_VERTEX_COLOR || pass.defines.USE_PBR_MAP || pass.defines.USE_ALBEDO_MAP || albedoTexture
        || pass.defines.USE_METALLIC_ROUGHNESS_MAP || pass.defines.USE_EMISSIVE_MAP);
    const emissiveHandle = pass.getHandle('emissive');
    if (!approximate && emissiveHandle) {
        const emissive = pass.getUniform(emissiveHandle, new Vec4());
        approximate = emissive.x > 0 || emissive.y > 0 || emissive.z > 0;
    }
    return {
        albedo,
        metallic,
        cullMode: pass.rasterizerState.cullMode,
        approximate,
        albedoTexture,
        pbrTexture: pass.defines.USE_PBR_MAP ? material.getProperty('pbrMap', 0) : null,
        metallicRoughnessTexture: pass.defines.USE_METALLIC_ROUGHNESS_MAP ? material.getProperty('metallicRoughnessMap', 0) : null,
    };
}

function readMaterial (material: Material | null, textures: Map<Texture2D, TextureAverage | null>): SurfaceMaterial | null {
    const input = readSurfaceInputs(material);
    if (!input) return null;

    const metallic = input.metallic * (readTexture(input.pbrTexture, textures)?.blue ?? 1)
        * (readTexture(input.metallicRoughnessTexture, textures)?.blue ?? 1);
    const average = readTexture(input.albedoTexture, textures)?.albedo;
    const { albedo, approximate, cullMode } = input;
    if (average) {
        for (let channel = 0; channel < 3; ++channel) albedo[channel] *= average[channel];
    }
    const diffuse = 1 - clamp01(metallic);
    for (let channel = 0; channel < 3; ++channel) albedo[channel] = clamp01(albedo[channel] * diffuse);
    return { albedo, cullMode, approximate };
}

function readOccluderMaterial (material: Material | null): SurfaceMaterial | null {
    const pass = material?.passes[0];
    if (!pass || !pass.depthStencilState.depthTest || !pass.depthStencilState.depthWrite
        || pass.defines.USE_ALPHA_TEST || pass.blendState.targets.some((target) => target.blend)) return null;
    return { albedo: [0, 0, 0], cullMode: pass.rasterizerState.cullMode, approximate: false };
}

function getTrainingMesh (renderer: MeshRenderer): Mesh | null {
    const { mesh, node } = renderer;
    // Exclude skinning and renderer subclasses without pulling optional engine modules into this feature.
    return mesh && renderer.constructor === MeshRenderer && node.mobility === MobilityMode.Static
        && renderer.bakeSettings.bakeToLightProbe && !mesh.struct.dynamic && !mesh.struct.morph ? mesh : null;
}

function getTrainingPositionLayout (mesh: Mesh, primitive: Mesh.IStruct['primitives'][number]): TrainingPositionLayout | null {
    if (primitive.primitiveMode !== PrimitiveMode.TRIANGLE_LIST) return null;
    for (const index of primitive.vertexBundelIndices) {
        const bundle = mesh.struct.vertexBundles[index];
        if (!bundle) continue;
        const attribute = bundle.attributes.findIndex(({ name }) => name === AttributeName.ATTR_POSITION);
        if (attribute < 0) continue;
        const { format } = bundle.attributes[attribute];
        if (format !== Format.RGB32F && format !== Format.RGBA32F) return null;
        const { stride, count } = bundle.view;
        let { offset } = bundle.view;
        for (let i = 0; i < attribute; ++i) {
            const info = FormatInfos[bundle.attributes[i].format];
            if (!info) return null;
            offset += info.size;
        }
        return { format, stride, count, offset };
    }
    return null;
}

function getTrainingPositionReader (data: Uint8Array, { format, stride, count, offset }: TrainingPositionLayout): (index: number, out: Vec3) => void {
    const bytesPerFloat = Float32Array.BYTES_PER_ELEMENT;
    const length = (count - 1) * stride + FormatInfos[format].size;
    // Use the offsets of Mesh.readAttribute, but read directly in the triangle loop to avoid an uninterruptible full decode.
    if (offset % bytesPerFloat === 0 && stride % bytesPerFloat === 0) {
        const values = new Float32Array(data.buffer, offset, length / bytesPerFloat);
        const elementsPerVertex = stride / bytesPerFloat;
        return (index, out): void => {
            const start = index * elementsPerVertex;
            out.set(values[start], values[start + 1], values[start + 2]);
        };
    }
    const view = new DataView(data.buffer, offset, length);
    const { isLittleEndian } = sys;
    return (index, out): void => {
        const start = index * stride;
        out.set(
            view.getFloat32(start, isLittleEndian),
            view.getFloat32(start + bytesPerFloat, isLittleEndian),
            view.getFloat32(start + 2 * bytesPerFloat, isLittleEndian),
        );
    };
}

let editorObjectIds: WeakMap<object, number> | undefined;
let nextEditorObjectId = 0;

function editorObjectId (value: object | null | undefined): number {
    if (!value) return 0;
    const ids = editorObjectIds ??= new WeakMap();
    let id = ids.get(value);
    if (id === undefined) {
        id = ++nextEditorObjectId;
        ids.set(value, id);
    }
    return id;
}

function appendTextureRevision (revision: number[], value: unknown): void {
    if (!(value instanceof Texture2D)) {
        revision.push(0, 0, 0, 0, 0);
        return;
    }
    const image = value.image;
    revision.push(editorObjectId(image), editorObjectId(image?.data), image?.width ?? 0, image?.height ?? 0, image?.format ?? 0);
}

/**
 * Cheap Scene View edit detector. The full training fingerprint still comes from
 * captureNeuralScene. Here, mesh and image replacements are observed by identity.
 */
export function getEditorTrainingInputRevision (root: Node): string {
    const revision = [editorObjectId(root)];
    const materialRevisions = new Map<Material | null, number[] | null>();
    for (const renderer of root.getComponentsInChildren(MeshRenderer)) {
        if (!renderer.enabledInHierarchy) continue;
        const mesh = getTrainingMesh(renderer);
        if (!mesh?.data.byteLength) continue;
        const world = renderer.node.worldMatrix;
        const determinant = world.determinant();
        if (!Number.isFinite(determinant) || determinant === 0) continue;

        const start = revision.length;
        for (const [slot, primitive] of mesh.struct.primitives.entries()) {
            const layout = getTrainingPositionLayout(mesh, primitive);
            if (!layout) continue;
            const material = renderer.getRenderMaterial(slot) ?? null;
            if (!materialRevisions.has(material)) {
                const input = readSurfaceInputs(material);
                if (input) {
                    const values = [...input.albedo, input.metallic, input.cullMode];
                    appendTextureRevision(values, input.albedoTexture);
                    appendTextureRevision(values, input.pbrTexture);
                    appendTextureRevision(values, input.metallicRoughnessTexture);
                    materialRevisions.set(material, values);
                } else materialRevisions.set(material, null);
            }
            const values = materialRevisions.get(material);
            if (values) revision.push(slot, layout.format, editorObjectId(primitive), ...values);
        }
        if (revision.length !== start) {
            revision.push(-1, editorObjectId(renderer), editorObjectId(mesh), editorObjectId(mesh.data));
            Mat4.toArray(revision, world, revision.length);
        }
    }
    return revision.join(',');
}

/* eslint-disable no-await-in-loop -- Yield bounded main-thread slices while sequentially copying geometry. */
/** Capture the supported static diffuse scene as transferable, independent triangle buffers. */
export async function captureNeuralScene (
    root: Node,
    lightDomain: ProbeBounds,
    interrupted: () => boolean,
    options?: { occlusionOnly: boolean },
): Promise<NeuralSceneCapture> {
    const diagnostics: NeuralSceneDiagnostics = {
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
    const textures = new Map<Texture2D, TextureAverage | null>();
    const materialCache = new Map<Material | null, SurfaceMaterial | null>();
    let sliceDeadline = performance.now() + captureSliceMs;
    const checkInterrupted = (): void => {
        if (interrupted()) throw new Error('Neural probe scene capture was cancelled.');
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
        const mesh = getTrainingMesh(renderer);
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
            const layout = getTrainingPositionLayout(mesh, primitive);
            if (!layout) {
                ++diagnostics.unsupportedGeometry;
                continue;
            }

            const renderMaterial = renderer.getRenderMaterial(slot) ?? null;
            if (!materialCache.has(renderMaterial)) {
                const material = options?.occlusionOnly ? readOccluderMaterial(renderMaterial) : readMaterial(renderMaterial, textures);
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
            let readPosition: ReturnType<typeof getTrainingPositionReader>;
            let indices: Uint8Array | Uint16Array | Uint32Array | null;
            try {
                readPosition = getTrainingPositionReader(meshData, layout);
                indices = mesh.readIndices(slot);
            } catch {
                ++diagnostics.unsupportedGeometry;
                continue;
            }

            const triangleCount = Math.floor((indices?.length ?? vertexCount) / 3);
            if (diagnostics.sourceTriangles + triangleCount > triangleLimit) {
                throw new Error(`The scene exceeds the ${triangleLimit} triangle capture limit. `
                    + 'Narrow the capture root or exclude meshes from probe baking.');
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
            const [r, g, b] = material.albedo;
            areaSum += surfaceArea;
            reflectedArea += surfaceArea * (0.2126 * r + 0.7152 * g + 0.0722 * b);
            ++diagnostics.sourceSubMeshes;
            diagnostics.sourceTriangles += next / 9;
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
            for (; triangle < next; ++triangle) albedos.set(piece.material.albedo, triangle * 3);
        }
    }
    checkInterrupted();
    const diffuseReflectance = !options?.occlusionOnly && areaSum > 0 ? reflectedArea / areaSum : undefined;
    return { snapshot: { positions, albedos, twoSided, lightDomain, diffuseReflectance }, diagnostics };
}
/* eslint-enable no-await-in-loop */
