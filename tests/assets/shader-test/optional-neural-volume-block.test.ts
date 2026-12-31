import { EffectAsset } from '../../../cocos/asset/assets/effect-asset';
import { API, Device, ShaderInfo, ShaderStageFlagBit, deviceManager } from '../../../cocos/gfx';
import { ProgramLib } from '../../../cocos/render-scene/core/program-lib';
import { UBONeuralVolumeSH, localDescriptorSetLayout } from '../../../cocos/rendering/define';
import {
    LayoutGraphData, LayoutGraphDataValue, PipelineLayoutData, RenderPhaseData, RenderStageData,
} from '../../../cocos/rendering/custom/layout-graph';
import { UpdateFrequency } from '../../../cocos/rendering/custom/types';
import {
    getEffectShader, makeProgramInfo, overwriteProgramBlockInfo,
} from '../../../cocos/rendering/custom/web-program-library';

test('ordinary web shaders can carry the inactive WeChat probe block without allocating its descriptor', () => {
    const blockName = UBONeuralVolumeSH.NAME;
    const frag = `#if CC_USE_SHARED_NEURAL_SURFACE_SH
layout(set = 2, binding = 18) uniform
${blockName} { vec4 probeSH[896]; };
#endif
`;
    const emptyBuiltin = { blocks: [], samplerTextures: [], buffers: [], images: [] };
    const effect = new EffectAsset();
    const instance = {
        ...emptyBuiltin,
        rate: UpdateFrequency.PER_INSTANCE,
        samplers: [],
        textures: [],
        subpassInputs: [],
        blocks: [{ ...UBONeuralVolumeSH.LAYOUT, stageFlags: ShaderStageFlagBit.FRAGMENT }],
    };
    const shader: EffectAsset.IShaderInfo = {
        ...instance,
        name: 'probe-block-fallback',
        hash: 0,
        glsl4: { vert: '', frag },
        glsl3: { vert: '', frag },
        glsl1: { vert: '', frag: '' },
        builtins: {
            locals: { ...emptyBuiltin, blocks: [{ name: blockName, defines: ['CC_USE_SHARED_NEURAL_SURFACE_SH'] }] },
            globals: emptyBuiltin,
            statistics: {},
        },
        defines: [{ name: 'CC_USE_SHARED_NEURAL_SURFACE_SH', type: 'boolean' }],
        attributes: [],
        blocks: [],
        descriptors: [instance],
    };
    effect.shaders.push(shader);
    const legacy = new ProgramLib();
    legacy.define(shader);
    expect(localDescriptorSetLayout.layouts[blockName]).toBeUndefined();
    expect(legacy.getTemplateInfo(shader.name).shaderInfo.blocks).toEqual([]);

    const graph = new LayoutGraphData();
    const pass = graph.addVertex(LayoutGraphDataValue.RenderStage, new RenderStageData(), 'default',
        UpdateFrequency.PER_PASS, new PipelineLayoutData());
    graph.addVertex(LayoutGraphDataValue.RenderPhase, new RenderPhaseData(), 'default',
        UpdateFrequency.PER_PHASE, new PipelineLayoutData(), pass);
    const [, , , filtered] = getEffectShader(graph, effect, { program: shader.name });
    expect(filtered?.descriptors[UpdateFrequency.PER_INSTANCE].blocks).toEqual([]);
    expect(instance.blocks).toHaveLength(1);
    const program = makeProgramInfo('probe', filtered!);
    const device = jest.spyOn(deviceManager, 'gfxDevice', 'get').mockReturnValue({ gfxAPI: API.WEBGPU } as Device);
    try {
        overwriteProgramBlockInfo(new ShaderInfo(), program);
        expect(program.glsl4.frag).toBe(frag);
    } finally {
        device.mockRestore();
    }
});
