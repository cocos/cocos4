import type { EffectAsset } from '../../../cocos/asset/assets/effect-asset';
import { SampleType, ShaderStageFlagBit, Type } from '../../../cocos/gfx';
import type { ShaderInfo } from '../../../cocos/gfx';
import { bindGLSamplers } from '../../../cocos/gfx/gl-shader';
import type { GLGPUShader } from '../../../cocos/gfx/gl-shader';
import { DescriptorSetData, LayoutGraphData, PipelineLayoutData, ShaderProgramData } from '../../../cocos/rendering/custom/layout-graph';
import { makeDescriptorSetLayoutData } from '../../../cocos/rendering/custom/layout-graph-utils';
import { UpdateFrequency } from '../../../cocos/rendering/custom/types';
import { makeShaderInfo } from '../../../cocos/rendering/custom/web-program-library';
import { localDescriptorSetLayout, SetIndex } from '../../../cocos/rendering/define';

function descriptors (rate: UpdateFrequency, blocks: string[], samplers: string[]): EffectAsset.IDescriptorInfo {
    const stageFlags = ShaderStageFlagBit.FRAGMENT;
    return {
        rate,
        blocks: blocks.map((name, binding) => ({ name, binding, members: [], stageFlags })),
        samplerTextures: samplers.map((name, index) => ({
            name, binding: blocks.length + index, type: Type.SAMPLER2D, count: 1, stageFlags, sampleType: SampleType.FLOAT,
        })),
        samplers: [],
        textures: [],
        buffers: [],
        images: [],
        subpassInputs: [],
    };
}

// Include only a subset of the local bindings in the shader. Unused slots still reserve space for other variants.
function buildShader (extra: number[], passSamplers: number, phaseSamplers: number, fixed: boolean): ShaderInfo {
    const graph = new LayoutGraphData();
    const pass = new PipelineLayoutData();
    const phase = new PipelineLayoutData();
    const program = new ShaderProgramData();
    const names = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, i) => prefix + i);
    const install = (layout: PipelineLayoutData, set: number, info: EffectAsset.IDescriptorInfo): void => {
        layout.getSets().set(info.rate, new DescriptorSetData(makeDescriptorSetLayoutData(graph, info.rate, set, info)));
    };
    install(pass, SetIndex.GLOBAL, descriptors(UpdateFrequency.PER_PASS, names('pass', 3), names('passTex', passSamplers)));
    install(phase, 3, descriptors(UpdateFrequency.PER_PHASE, ['phase'], names('phaseTex', phaseSamplers)));
    const material = descriptors(UpdateFrequency.PER_BATCH, names('material', 9), ['albedo']);
    install(program.layout, SetIndex.MATERIAL, material);
    const optional = ['CCNeuralSurfaceSH', 'CCNeuralPointShadow', 'CCNeuralVolumeSH'];
    const blocks = ['CCSH', 'CCForwardLight', ...extra.map((binding) => optional[binding - 16])];
    const local = descriptors(UpdateFrequency.PER_INSTANCE, blocks, ['cc_reflectionProbeDataMap', 'cc_jointTexture']);
    if (!fixed) install(program.layout, SetIndex.LOCAL, local);
    const shader = { descriptors: [local, material] } as EffectAsset.IShaderInfo;
    const original = localDescriptorSetLayout.bindings;
    try {
        // Emulate independently stripped features, including gaps in the logical IDs.
        localDescriptorSetLayout.bindings = original.filter(({ binding }) => binding < 16 || extra.includes(binding));
        return makeShaderInfo(graph, pass, phase, shader, program, fixed)[0];
    } finally {
        localDescriptorSetLayout.bindings = original;
    }
}

interface BindingCase {
    extra: number[];
    pass: number;
    phase: number;
}

test.each([
    { extra: [], pass: 0, phase: 0 },
    { extra: [16], pass: 0, phase: 0 },
    { extra: [17], pass: 0, phase: 0 },
    { extra: [16, 17], pass: 0, phase: 1 },
    { extra: [16, 18], pass: 1, phase: 1 },
    { extra: [16, 17, 18], pass: 0, phase: 0 },
])('fixed local blocks $extra preserve GL slots with $pass pass and $phase phase samplers', ({ extra, pass, phase }: BindingCase) => {
    const info = buildShader(extra, pass, phase, true);
    const first = pass + phase;
    const samplers = info.samplerTextures.filter((s) => s.set === SetIndex.LOCAL);
    expect(samplers.map((s) => [s.binding, s.flattened])).toEqual([[15, first + 8], [7, first]]);
    expect(info.samplerTextures.find((s) => s.name === 'albedo')?.flattened).toBe(first + 9);
    const blocks = info.blocks.filter((b) => b.set === SetIndex.LOCAL);
    expect(blocks.map((b) => [b.binding, b.flattened])).toEqual([[6, 10], [1, 5], ...extra.map((id, i) => [id, 11 + i])]);
    expect(info.blocks.find((b) => b.name === 'material8')?.flattened).toBe(19 + extra.length);
    expect(new Set(info.blocks.map((b) => b.flattened)).size).toBe(info.blocks.length);

    const gl = { getUniformLocation: () => ({}), useProgram: jest.fn(), uniform1iv: jest.fn() } as unknown as WebGLRenderingContext;
    const gpu: GLGPUShader = {
        name: 'fixed-local',
        blocks: info.blocks,
        samplerTextures: info.samplerTextures,
        glProgram: {},
        glSamplerTextures: [],
        glInputs: [],
        glBlocks: [],
        gpuStages: [],
    };
    const cache = { glProgram: null, texUnitCacheMap: {} };
    expect(bindGLSamplers(gl, gpu, cache, { flexibleSet: 1, samplerTextureOffsets: [], blockOffsets: [] }, 32, true, () => true)).toBe(true);
    expect(gpu.glSamplerTextures.find((s) => s.set === SetIndex.LOCAL && s.binding === 7)?.units[0]).toBe(first);
});

test('generated local layouts retain their own uniform and sampler capacities', () => {
    const info = buildShader([], 1, 2, false);
    expect(info.blocks.filter((b) => b.set === SetIndex.LOCAL).map((b) => b.flattened)).toEqual([4, 5]);
    expect(info.blocks.find((b) => b.name === 'material8')?.flattened).toBe(14);
    expect(info.samplerTextures.filter((s) => s.set === SetIndex.LOCAL).map((s) => s.flattened)).toEqual([3, 4]);
    expect(info.samplerTextures.find((s) => s.name === 'albedo')?.flattened).toBe(5);
});
