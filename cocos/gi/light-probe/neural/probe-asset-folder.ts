const managedFolder = 'NeuralProbeModels';

function assetDirectory (url: string): string | null {
    if (!url.startsWith('db://assets/')) return null;
    const parts = url.slice('db://assets/'.length).split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) return null;
    return url.slice(0, url.lastIndexOf('/'));
}

/** Only use URLs resolved by Creator's AssetDB. Managed outputs follow the scene across bundles. */
export function probeAssetFolder (sceneUrl: unknown, boundUrl?: unknown): string | null {
    if (typeof sceneUrl !== 'string' || !sceneUrl.endsWith('.scene')) return null;
    const sceneDir = assetDirectory(sceneUrl);
    if (!sceneDir) return null;

    // Preserve a custom location if the author moved the bound model or cache.
    const boundDir = typeof boundUrl === 'string' && /\.(bin|json)$/i.test(boundUrl) && assetDirectory(boundUrl);
    if (boundDir && !boundDir.endsWith(`/${managedFolder}`)) return boundDir;
    return `${sceneDir}/${managedFolder}`;
}
