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
import { PixelFormat } from '../../asset/assets/asset-enum';
import { Texture2D } from '../../asset/assets/texture-2d';
import type { Material } from '../../asset/assets/material';
import { Vec3, Vec4, clamp01 } from '../../core';
import { AttributeName, CullMode, Format, PrimitiveMode } from '../../gfx';
import { MobilityMode } from '../../scene-graph/node-enum';
import type { Node } from '../../scene-graph/node';
import { isNeuralProbeMaterial } from './neural/material';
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

interface SurfacePiece {
    readonly positions: Float32Array;
    readonly material: SurfaceMaterial;
}

interface TextureAverage {
    readonly albedo: ProbePoint;
    readonly blue: number;
}

// Bound main-thread copies. Transport simplification is a separate Worker step.
const triangleLimit = 350_000;
const textureSampleSide = 8;
const textureSampleLimit = 64;
const captureSliceMs = 4;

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

function readMaterial (material: Material | null, textures: Map<Texture2D, TextureAverage | null>): SurfaceMaterial | null {
    const pass = material?.passes[0];
    if (!material || !isNeuralProbeMaterial(material) || !pass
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
    let metallic = pbr.z;
    const albedo: ProbePoint = [color.x * scale.x, color.y * scale.y, color.z * scale.z];
    if (!albedo.every(Number.isFinite) || !Number.isFinite(metallic)) return null;

    let approximate = !!(pass.defines.USE_VERTEX_COLOR || pass.defines.USE_PBR_MAP
        || pass.defines.USE_METALLIC_ROUGHNESS_MAP || pass.defines.USE_EMISSIVE_MAP);
    if (pass.defines.USE_PBR_MAP) {
        metallic *= readTexture(material.getProperty('pbrMap', 0), textures)?.blue ?? 1;
    }
    if (pass.defines.USE_METALLIC_ROUGHNESS_MAP) {
        metallic *= readTexture(material.getProperty('metallicRoughnessMap', 0), textures)?.blue ?? 1;
    }
    if (pass.defines.USE_ALBEDO_MAP) {
        const texture = material.getProperty('albedoMap', 0) ?? material.getProperty('mainTexture', 0);
        const average = readTexture(texture, textures)?.albedo;
        if (average) {
            for (let channel = 0; channel < 3; ++channel) albedo[channel] *= average[channel];
        }
        approximate = true;
    }

    const emissiveHandle = pass.getHandle('emissive');
    if (!approximate && emissiveHandle) {
        const emissive = pass.getUniform(emissiveHandle, new Vec4());
        approximate = emissive.x > 0 || emissive.y > 0 || emissive.z > 0;
    }
    const diffuse = 1 - clamp01(metallic);
    for (let channel = 0; channel < 3; ++channel) albedo[channel] = clamp01(albedo[channel] * diffuse);
    return { albedo, cullMode: pass.rasterizerState.cullMode, approximate };
}

/** Capture the supported static diffuse scene as transferable, independent triangle buffers. */
export async function captureNeuralScene (
    root: Node, lightDomain: ProbeBounds, interrupted: () => boolean,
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
    const vertex = new Vec3();
    const textures = new Map<Texture2D, TextureAverage | null>();
    const materialCache = new Map<Material | null, SurfaceMaterial | null>();
    let sliceDeadline = performance.now() + captureSliceMs;
    const yieldSlice = async (): Promise<void> => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (interrupted()) throw new Error('Neural probe scene capture was cancelled.');
        sliceDeadline = performance.now() + captureSliceMs;
    };

    for (const renderer of root.getComponentsInChildren(MeshRenderer)) {
        ++diagnostics.meshRenderers;
        if (!renderer.enabledInHierarchy) {
            ++diagnostics.inactiveRenderers;
            continue;
        }
        const { mesh, node } = renderer;
        // Exact MeshRenderer excludes skinning and other renderer subclasses without pulling optional engine modules into this feature.
        if (!mesh || renderer.constructor !== MeshRenderer || node.mobility !== MobilityMode.Static
            || !renderer.bakeSettings.bakeToLightProbe || mesh.struct.dynamic || mesh.struct.morph) {
            ++diagnostics.excludedRenderers;
            continue;
        }
        if (!mesh.data.byteLength) {
            ++diagnostics.unsupportedGeometry;
            continue;
        }

        const world = node.worldMatrix.clone();
        const determinant = world.determinant();
        if (!Number.isFinite(determinant) || determinant === 0) {
            ++diagnostics.unsupportedGeometry;
            continue;
        }
        for (const [slot, primitive] of mesh.struct.primitives.entries()) {
            if (performance.now() >= sliceDeadline) await yieldSlice();
            let positionFormat = Format.UNKNOWN;
            for (const bundle of primitive.vertexBundelIndices) {
                const attribute = mesh.struct.vertexBundles[bundle]?.attributes.find((attr) => attr.name === AttributeName.ATTR_POSITION);
                if (attribute) {
                    positionFormat = attribute.format;
                    break;
                }
            }
            if (primitive.primitiveMode !== PrimitiveMode.TRIANGLE_LIST
                || (positionFormat !== Format.RGB32F && positionFormat !== Format.RGBA32F)) {
                ++diagnostics.unsupportedGeometry;
                continue;
            }

            const renderMaterial = renderer.getRenderMaterial(slot) ?? null;
            if (!materialCache.has(renderMaterial)) materialCache.set(renderMaterial, readMaterial(renderMaterial, textures));
            const material = materialCache.get(renderMaterial);
            if (!material) {
                ++diagnostics.unsupportedMaterials;
                continue;
            }
            if (material.approximate) ++diagnostics.approximateMaterials;

            let positions: Float32Array;
            let indices: Uint8Array | Uint16Array | Uint32Array | null;
            try {
                const attribute = mesh.readAttribute(slot, AttributeName.ATTR_POSITION);
                if (!(attribute instanceof Float32Array)) {
                    ++diagnostics.unsupportedGeometry;
                    continue;
                }
                positions = attribute;
                indices = mesh.readIndices(slot);
            } catch {
                ++diagnostics.unsupportedGeometry;
                continue;
            }

            const stride = positionFormat === Format.RGBA32F ? 4 : 3;
            const vertexCount = positions.length / stride;
            const triangleCount = Math.floor((indices?.length ?? vertexCount) / 3);
            if (diagnostics.sourceTriangles + triangleCount > triangleLimit) {
                throw new Error(`The scene exceeds the ${triangleLimit} triangle capture limit. Narrow the capture root or exclude meshes from probe baking.`);
            }
            const triangles = new Float32Array(triangleCount * 9);
            const reverse = (determinant < 0) !== (material.cullMode === CullMode.FRONT);
            let next = 0;
            for (let first = 0; first < triangleCount * 3; first += 3) {
                if (first % 1536 === 0 && performance.now() >= sliceDeadline) await yieldSlice();
                let valid = true;
                for (let corner = 0; corner < 3; ++corner) {
                    const relative = reverse && corner > 0 ? 3 - corner : corner;
                    const index = indices ? indices[first + relative] : first + relative;
                    if (index >= vertexCount) {
                        valid = false;
                        break;
                    }
                    const offset = index * stride;
                    Vec3.transformAffine(vertex, vertex.set(positions[offset], positions[offset + 1], positions[offset + 2]), world);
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
                if (!valid || Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) <= 1e-12) {
                    ++diagnostics.degenerateTriangles;
                    continue;
                }
                next += 9;
            }
            if (!next) continue;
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
        if (performance.now() >= sliceDeadline) await yieldSlice();
        const count = piece.positions.length / 9;
        positions.set(piece.positions, triangle * 9);
        if (piece.material.cullMode === CullMode.NONE) twoSided.fill(1, triangle, triangle + count);
        for (let index = 0; index < count; ++index, ++triangle) {
            if (index % 512 === 0 && performance.now() >= sliceDeadline) await yieldSlice();
            albedos.set(piece.material.albedo, triangle * 3);
        }
    }
    return { snapshot: { positions, albedos, twoSided, lightDomain }, diagnostics };
}
