import { isInactiveProbeBlock } from '../../../cocos/gi/light-probe/receivers/settings';
import { LayoutGraphData } from '../../../cocos/rendering/custom/layout-graph';
import { makeLocalDescriptorSetLayoutData } from '../../../cocos/rendering/custom/web-program-library';
import {
    SetIndex, UBOSH, UBONeuralSurfaceSH, UBONeuralPointShadow, UBONeuralVolumeSH, bindingMappingInfo, localDescriptorSetLayout,
} from '../../../cocos/rendering/define';

test('WeChat shared SH keeps binding 18 in the absence of the optional point shadow block', () => {
    const bindings = [...Array.from({ length: 17 }, (_, i) => i), 18];
    expect(localDescriptorSetLayout.bindings.map((b) => b.binding)).toEqual(bindings);
    expect(localDescriptorSetLayout.bindings[6]).toBe(UBOSH.DESCRIPTOR);
    expect(bindingMappingInfo.maxBlockCounts[SetIndex.LOCAL]).toBe(9);
    expect(bindingMappingInfo.maxSamplerTextureCounts[SetIndex.LOCAL]).toBe(9);
    expect(UBONeuralPointShadow).toBeNull();
    expect(isInactiveProbeBlock('CCNeuralPointShadow')).toBe(true);
    expect(isInactiveProbeBlock('CCNeuralVolumeSH')).toBe(false);
    expect(localDescriptorSetLayout.layouts.CCNeuralSurfaceSH).toBe(UBONeuralSurfaceSH.LAYOUT);
    expect(localDescriptorSetLayout.layouts.CCNeuralVolumeSH).toBe(UBONeuralVolumeSH.LAYOUT);
    const layout = makeLocalDescriptorSetLayoutData(new LayoutGraphData(), localDescriptorSetLayout);
    expect(layout.descriptorBlocks.map((b) => b.offset)).toEqual(bindings);
});
