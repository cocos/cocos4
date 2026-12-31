import { EffectAsset } from '../../../cocos/asset/assets/effect-asset';
import { API, Device, ShaderInfo, ShaderStageFlagBit, deviceManager } from '../../../cocos/gfx';
import { ProgramLib } from '../../../cocos/render-scene/core/program-lib';
import {
    ModelLocalBindings, SetIndex, UBOSH, UBONeuralSurfaceSH, UBONeuralPointShadow, UBONeuralVolumeSH, bindingMappingInfo, localDescriptorSetLayout,
} from '../../../cocos/rendering/define';
import {
    LayoutGraphData, LayoutGraphDataValue, PipelineLayoutData, RenderPhaseData, RenderStageData,
} from '../../../cocos/rendering/custom/layout-graph';
import { UpdateFrequency } from '../../../cocos/rendering/custom/types';
import {
    getEffectShader, makeProgramInfo, overwriteProgramBlockInfo,
} from '../../../cocos/rendering/custom/web-program-library';
import { captureWarnIDs } from '../../utils/log-capture';

const runtimeBlocks = [
    { NAME: 'CCNeuralSurfaceSH', BINDING: ModelLocalBindings.UBO_NEURAL_SURFACE_SH },
    { NAME: 'CCNeuralPointShadow', BINDING: ModelLocalBindings.UBO_NEURAL_POINT_SHADOW },
    { NAME: 'CCNeuralVolumeSH', BINDING: ModelLocalBindings.UBO_NEURAL_VOLUME_SH },
];

test('disabling runtime probes preserves the baked SH layout even on WeChat', () => {
    expect(bindingMappingInfo.maxBlockCounts[SetIndex.LOCAL]).toBe(7);
    expect(bindingMappingInfo.maxSamplerTextureCounts[SetIndex.LOCAL]).toBe(9);
    expect(localDescriptorSetLayout.layouts.CCSH).toBe(UBOSH.LAYOUT);
    expect(localDescriptorSetLayout.bindings[6]).toBe(UBOSH.DESCRIPTOR);
    expect(UBONeuralSurfaceSH).toBeNull();
    expect(UBONeuralPointShadow).toBeNull();
    expect(UBONeuralVolumeSH).toBeNull();
    for (const block of runtimeBlocks) {
        expect(localDescriptorSetLayout.layouts[block.NAME]).toBeUndefined();
        expect(localDescriptorSetLayout.bindings[block.BINDING]).toBeUndefined();
    }
});

test('both pipelines keep CCSH and skip all inactive runtime blocks in shared effect metadata', () => {
    const macros = ['CC_USE_NEURAL_SURFACE_SH', 'CC_USE_NEURAL_POINT_SHADOW', 'CC_USE_SHARED_NEURAL_SURFACE_SH', 'CC_USE_LIGHT_PROBE'];
    const blocks = [...runtimeBlocks, UBOSH].map(({ NAME, BINDING }) => ({
        name: NAME, binding: BINDING, members: [], stageFlags: ShaderStageFlagBit.FRAGMENT,
    }));
    const guarded = blocks.slice(0, runtimeBlocks.length).map(({ name, binding }, i) => `#if ${macros[i]}
layout(set = 2, binding = ${binding}) uniform ${name} { vec4 probe; };
#endif
`).join('');
    // The binding rewriter must reach CCSH even when the previous blocks have no descriptors.
    const frag = `${guarded}layout(set = 2, binding = 0) uniform CCSH { vec4 sh[7]; };`;
    const empty = { blocks: [], samplerTextures: [], buffers: [], images: [] };
    const instance = { ...empty, rate: UpdateFrequency.PER_INSTANCE, samplers: [], textures: [], subpassInputs: [], blocks };
    const shader: EffectAsset.IShaderInfo = {
        ...instance,
        name: 'baked-probes-only',
        hash: 0,
        glsl4: { vert: '', frag },
        glsl3: { vert: '', frag },
        glsl1: { vert: '', frag: '' },
        builtins: {
            locals: { ...empty, blocks: blocks.map(({ name }, i) => ({ name, defines: [macros[i]] })) },
            globals: empty,
            statistics: {},
        },
        defines: macros.map((name) => ({ name, type: 'boolean' })),
        attributes: [],
        blocks: [],
        descriptors: [instance],
    };
    const warnings = captureWarnIDs();
    const legacy = new ProgramLib();
    legacy.define(shader);
    expect(legacy.getTemplateInfo(shader.name).shaderInfo.blocks).toEqual([UBOSH.LAYOUT]);
    expect(warnings.captured).toEqual([]);

    const effect = new EffectAsset();
    effect.shaders.push(shader);
    const graph = new LayoutGraphData();
    const pass = graph.addVertex(
        LayoutGraphDataValue.RenderStage,
        new RenderStageData(),
        'default',
        UpdateFrequency.PER_PASS,
        new PipelineLayoutData(),
    );
    graph.addVertex(
        LayoutGraphDataValue.RenderPhase,
        new RenderPhaseData(),
        'default',
        UpdateFrequency.PER_PHASE,
        new PipelineLayoutData(),
        pass,
    );
    const [, , , filtered] = getEffectShader(graph, effect, { program: shader.name });
    expect(filtered?.descriptors[UpdateFrequency.PER_INSTANCE].blocks).toEqual([expect.objectContaining({ name: 'CCSH', binding: 6 })]);
    expect(shader.descriptors[UpdateFrequency.PER_INSTANCE].blocks).toHaveLength(4);

    const program = makeProgramInfo('probe', filtered!);
    const info = new ShaderInfo();
    info.blocks.push(UBOSH.LAYOUT);
    const device = jest.spyOn(deviceManager, 'gfxDevice', 'get').mockReturnValue({ gfxAPI: API.WEBGPU } as Device);
    try {
        overwriteProgramBlockInfo(info, program);
        expect(program.glsl4.frag.startsWith(guarded)).toBe(true);
        expect(program.glsl4.frag).toMatch(/binding = 6\)\s+uniform\s+CCSH/);
    } finally {
        device.mockRestore();
    }
});
