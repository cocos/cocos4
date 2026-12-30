import type { EffectAsset } from '../../../cocos/asset/assets/effect-asset';
import { cclegacy, Vec4 } from '../../../cocos/core';
import {
    API, BindingMappingInfo, DescriptorSetInfo, DescriptorSetLayout, DescriptorSetLayoutInfo, Device, deviceManager, SampleType,
    Sampler, ShaderInfo, ShaderStageFlagBit, Texture, Type, Uniform,
} from '../../../cocos/gfx';
import { WebGL2DescriptorSetLayout } from '../../../cocos/gfx/webgl2/webgl2-descriptor-set-layout';
import { WebGL2DescriptorSet } from '../../../cocos/gfx/webgl2/webgl2-descriptor-set';
import { Pass } from '../../../cocos/render-scene/core/pass';
import { PassInstance } from '../../../cocos/render-scene/core/pass-instance';
import type { IProgramInfo, ITemplateInfo } from '../../../cocos/render-scene/core/program-lib';
import { ProgramLib, programLib } from '../../../cocos/render-scene/core/program-lib';
import { getBindingFromHandle } from '../../../cocos/render-scene/core/pass-utils';
import type { PipelineRuntime } from '../../../cocos/rendering/custom/pipeline';
import { bindingMappingInfo, getDeviceBindingMappingInfo, SetIndex } from '../../../cocos/rendering/define';

const optional = ['CCNeuralSurfaceSH', 'CCNeuralPointShadow', 'CCNeuralVolumeSH'];

function legacyFixture (api: API, names: string[], count: number, originalMapping = false): {
    shader: EffectAsset.IShaderInfo;
    template: IProgramInfo;
    layout: DescriptorSetLayout;
    data: ITemplateInfo;
    info: ShaderInfo;
    mapping: BindingMappingInfo;
    slots: number[];
    device: Device;
} {
    const empty = { blocks: [], samplerTextures: [], buffers: [], images: [] };
    const source = { vert: '', frag: '' };
    const stageFlags = ShaderStageFlagBit.FRAGMENT;
    const shader: EffectAsset.IShaderInfo = {
        ...empty,
        name: 'legacy-local-bindings',
        hash: 123,
        glsl1: source,
        glsl3: source,
        glsl4: source,
        attributes: [],
        defines: [],
        descriptors: [],
        samplers: [],
        textures: [],
        subpassInputs: [],
        builtins: {
            locals: {
                ...empty,
                blocks: ['CCSkinningTexture', 'CCSkinningAnimation', ...names].map((name) => ({ name, defines: [] })),
                samplerTextures: [{ name: 'cc_jointTexture', defines: [] }],
            },
            globals: empty,
            statistics: {},
        },
        blocks: Array.from({ length: count }, (_, binding) => ({
            binding, name: `material${binding}`, stageFlags, members: [new Uniform(`value${binding}`, Type.FLOAT4, 1)],
        })),
        samplerTextures: [{ name: 'albedo', binding: count, count: 1, type: Type.SAMPLER2D, sampleType: SampleType.FLOAT, stageFlags }],
    };
    const library = new ProgramLib();
    const template = library.define(shader);
    const mapping = originalMapping ? new BindingMappingInfo().copy(bindingMappingInfo) : getDeviceBindingMappingInfo();
    if (originalMapping) mapping.maxBlockCounts[SetIndex.LOCAL] = 8;
    const device = {
        gfxAPI: api,
        bindingMappingInfo: mapping,
        createDescriptorSetLayout (info: DescriptorSetLayoutInfo) {
            const layout = new WebGL2DescriptorSetLayout();
            layout.initialize(info);
            return layout;
        },
        createPipelineLayout: () => ({}),
        createShader: (info: ShaderInfo) => info,
    } as unknown as Device;
    const pipeline = { macros: {}, constantMacros: '', descriptorSetLayout: {} } as PipelineRuntime;
    const info = library.getGFXShader(device, shader.name, {}, pipeline) as unknown as ShaderInfo;
    const layout = library.getDescriptorSetLayout(device, shader.name);
    const data = library.getTemplateInfo(shader.name);
    const base = mapping.maxBlockCounts[SetIndex.GLOBAL];
    const slots = info.blocks.map((block) => base + block.binding + (block.set === SetIndex.MATERIAL ? mapping.maxBlockCounts[SetIndex.LOCAL] : 0));
    return { shader, template, layout, data, info, mapping, slots, device };
}

const rendering = cclegacy.rendering;
beforeEach(() => { cclegacy.rendering = undefined; });
afterEach(() => { cclegacy.rendering = rendering; });

test('legacy WebGL2 skips point slot 21 even with the original eight local uniform blocks', () => {
    const { info, slots } = legacyFixture(API.WEBGL2, [optional[1]], 10, true);
    expect(info.blocks.find((block) => block.name === optional[1])?.binding).toBe(17);
    expect(slots[2]).toBe(21);
    expect(slots[slots.length - 1]).toBe(22);
    expect(new Set(slots).size).toBe(slots.length);
});

test('legacy WebGL2 fits all optional blocks and ten material UBOs in 24 slots', () => {
    const { shader, template, layout, data, info, slots, mapping } = legacyFixture(API.WEBGL2, optional, 10);
    expect(mapping.maxBlockCounts[SetIndex.LOCAL]).toBe(7);
    expect(bindingMappingInfo.maxBlockCounts[SetIndex.LOCAL]).toBe(10);
    expect(new Set(slots).size).toBe(slots.length);
    expect(Math.max(...slots)).toBe(23);
    expect(template.blocks[9].binding).toBe(9);
    expect(shader.samplerTextures[0].binding).toBe(10);
    expect(getBindingFromHandle(data.handleMap.value9)).toBe(9);
    expect(getBindingFromHandle(data.handleMap.albedo)).toBe(10);
    expect(layout.descriptorIndices[data.materialBindings![9]]).toBe(9);
    expect(layout.descriptorIndices[data.materialBindings![10]]).toBe(10);
    expect(info.blocks.find((b) => b.name === 'material9')?.binding).toBe(12);
    expect(info.samplerTextures.find((s) => s.name === 'albedo')?.binding).toBe(13);
});

test('legacy WebGL2 leaves non-overlapping material bindings alone', () => {
    expect(legacyFixture(API.WEBGL2, optional, 9).data.materialBindings).toBeUndefined();
    expect(legacyFixture(API.WEBGL2, [], 10).data.materialBindings).toBeUndefined();
});

test.each([API.WEBGL, API.WEBGPU])('legacy backend %s keeps its original material bindings', (api: API) => {
    const { info, data } = legacyFixture(api, optional, 10);
    expect(data.materialBindings).toBeUndefined();
    expect(info.blocks.find((b) => b.name === 'material9')?.binding).toBe(9);
    expect(info.samplerTextures.find((s) => s.name === 'cc_jointTexture')?.binding).toBe(7);
    expect(info.blocks.filter((b) => optional.includes(b.name))).toHaveLength(api === API.WEBGL ? 0 : 3);
});

test('legacy Pass and PassInstance keep logical handles when writing remapped buffers and samplers', () => {
    const { shader, device } = legacyFixture(API.WEBGL2, optional, 10);
    programLib.define(shader);
    Object.assign(device, {
        capabilities: { uboOffsetAlignment: 16 },
        createBuffer: ({ offset }: { offset: number }) => ({ offset }),
        createDescriptorSet (info: DescriptorSetInfo) {
            const set = new WebGL2DescriptorSet();
            set.initialize(info);
            return set;
        },
    });
    const gfx = jest.spyOn(deviceManager, 'gfxDevice', 'get').mockReturnValue(device);
    try {
        class TestPass extends Pass {
            public init (): void {
                this._doInit({ program: shader.name, passIndex: 0, defines: {} });
            }
        }
        const pass = new TestPass({} as ConstructorParameters<typeof Pass>[0]);
        pass.init();
        expect(pass.getBinding('value9')).toBe(9);
        expect(pass.getBinding('albedo')).toBe(10);
        pass.setUniform(pass.getHandle('value9'), new Vec4(4, 3, 2, 1));
        const texture = {} as Texture;
        const sampler = {} as Sampler;
        pass.bindTexture(10, texture);
        pass.bindSampler(10, sampler);
        const instance = new PassInstance(pass, {} as ConstructorParameters<typeof PassInstance>[1]);
        for (const p of [pass, instance]) {
            expect(Array.from(p.blocks[9])).toEqual([4, 3, 2, 1]);
            expect(p.descriptorSet.getBuffer(12)).toEqual({ offset: 144 });
            expect(p.descriptorSet.getTexture(13)).toBe(texture);
            expect(p.descriptorSet.getSampler(13)).toBe(sampler);
        }
    } finally {
        gfx.mockRestore();
    }
});

test('custom pipeline keeps the original fixed-layout capacities', () => {
    cclegacy.rendering = { enableEffectImport: true };
    expect(getDeviceBindingMappingInfo()).toBe(bindingMappingInfo);
    expect(bindingMappingInfo.maxBlockCounts[SetIndex.LOCAL]).toBe(10);
});
