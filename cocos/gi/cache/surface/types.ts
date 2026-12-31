import type { ProbePoint, ProbeSceneSnapshot } from '../../light-probe/runtime/types';

export type ProbePlanarSite = readonly [number, number, number, number, number, number];
export type ProbePlanarRayCount = 32 | 64 | 96;

export interface ProbeSurfaceCacheSites {
    readonly boxes: readonly ProbePoint[];
    readonly fine: readonly ProbePlanarSite[];
    readonly coarse: readonly ProbePlanarSite[];
}

export interface ProbeSurfaceCacheStatistics {
    bvhHits: number;
    probeHits: number;
    planarHits: number;
    entryCount: number;
    pathBytes: number;
}

/** Retain the immutable triangle capture when sending an independent copy to a Worker. */
export function copyProbeSceneSnapshot (snapshot: ProbeSceneSnapshot): ProbeSceneSnapshot {
    return { ...snapshot, positions: snapshot.positions.slice(), albedos: snapshot.albedos.slice(), twoSided: snapshot.twoSided.slice() };
}
