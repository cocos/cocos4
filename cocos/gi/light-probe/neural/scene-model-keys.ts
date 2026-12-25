import { layouts } from './model-schema';
import { getProbeTrainingRecipes } from './training-recipes';
import type { ProbeLightKind, ProbePlacement, ProbeSceneSnapshot } from './types';

// This salt identifies the authored scene input layout. Keep saved assets
// compatible when only the trainer changes. Local training artifacts are
// separately versioned by the training and sampling revisions in cache.ts.
const sceneInputRevision = '4c94571f885325e69e73e846db1a415b127cc00909bc487406d9d16168c5e14d';

export async function sceneModelKeys (
    scene: ProbeSceneSnapshot,
    placement: ProbePlacement,
    kinds: readonly ProbeLightKind[],
    subtle = globalThis.crypto?.subtle,
    recipes = getProbeTrainingRecipes(),
): Promise<Map<ProbeLightKind, string>> {
    if (!subtle) throw new Error('SHA-256 is unavailable in this environment.');
    const hashes = await Promise.all([scene.positions, scene.albedos, scene.twoSided].map(
        async (array) => Array.from(new Uint8Array(await subtle.digest('SHA-256', array)))
            .map((x) => x.toString(16).padStart(2, '0')).join(''),
    ));
    const keys = await Promise.all(kinds.map(async (kind): Promise<[ProbeLightKind, string]> => {
        const recipe = JSON.stringify([sceneInputRevision, layouts[kind].format, scene.lightDomain,
            placement, recipes[kind], hashes]);
        const address = new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(recipe)));
        return [kind, Array.from(address).map((x) => x.toString(16).padStart(2, '0')).join('')];
    }));
    return new Map(keys);
}
