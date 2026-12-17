import type { Vec3 } from '../../../core';
import type { BufferAsset } from '../../../asset/assets/buffer-asset';
import { USE_NEURAL_RECEIVER_BUDGET } from '../../../render-scene/scene/neural-surface-sh';
import { createExactProbeVisibility } from './exact-probe-visibility';
import type { ProbeGeometryGuideClient, ProbeReceiverVisibilityInitialization } from './geometry-guide-client';
import { createProbeDepthVisibility } from './probe-visibility';
import type { RuntimeProbeVisibility } from './probe-visibility';
import { prepareReceiverVisibilityCache } from './receiver-visibility-cache';

/**
 * One receiver-to-probe test for geometry, model and hybrid fields. A receiver cache only
 * accelerates triangle queries. A depth-only Worker has no use for its decoded payload.
 */
export async function prepareReceiverVisibility (
    positions: readonly Readonly<Vec3>[],
    geometry: ProbeReceiverVisibilityInitialization,
    client: Pick<ProbeGeometryGuideClient, 'decodeReceiverVisibilityCache'>,
    asset: BufferAsset | null,
    current: () => boolean,
): Promise<RuntimeProbeVisibility | null> {
    if (!geometry.occluders) return createProbeDepthVisibility(positions, geometry.visibility);
    // Synchronous receivers query the live BVH directly. Don't transfer, unpack or retain
    // a duplicate table on platforms where no receiver will read it.
    const cache = USE_NEURAL_RECEIVER_BUDGET && asset?.validate()
        ? await prepareReceiverVisibilityCache(asset.buffer(), (bytes) => client.decodeReceiverVisibilityCache(bytes)) : undefined;
    if (!current()) return null;
    return createExactProbeVisibility(positions, geometry.occluders, cache);
}
