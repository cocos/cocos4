import { isInactiveProbeBlock } from '../../../cocos/gi/light-probe/receivers/settings';
import { LayoutGraphData } from '../../../cocos/rendering/custom/layout-graph';
import { makeLocalDescriptorSetLayoutData } from '../../../cocos/rendering/custom/web-program-library';
import {
    SetIndex, UBOSH, UBONeuralSurfaceSH, UBONeuralPointShadow, UBONeuralVolumeSH, bindingMappingInfo, localDescriptorSetLayout,
} from '../../../cocos/rendering/define';

test('point shadows alone keep the original SH and sampler slots and skip surface descriptors', () => {
    const original = Array.from({ length: 16 }, (_, i) => i);
    const bindings = [...original, 17];
    expect(localDescriptorSetLayout.bindings.map((b) => b.binding)).toEqual(bindings);
    expect(localDescriptorSetLayout.bindings[6]).toBe(UBOSH.DESCRIPTOR);
    expect(bindingMappingInfo.maxBlockCounts[SetIndex.LOCAL]).toBe(8);
    expect(bindingMappingInfo.maxSamplerTextureCounts[SetIndex.LOCAL]).toBe(9);
    expect(UBONeuralSurfaceSH).toBeNull();
    expect(UBONeuralVolumeSH).toBeNull();
    expect(isInactiveProbeBlock('CCNeuralPointShadow')).toBe(false);
    expect(isInactiveProbeBlock('CCNeuralSurfaceSH')).toBe(true);
    expect(localDescriptorSetLayout.layouts.CCNeuralPointShadow).toBe(UBONeuralPointShadow.LAYOUT);
    const layout = makeLocalDescriptorSetLayoutData(new LayoutGraphData(), localDescriptorSetLayout);
    expect(layout.descriptorBlocks.map((b) => b.offset)).toEqual(bindings);
});
