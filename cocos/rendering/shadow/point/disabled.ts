// Build-only compatibility entry. Projects importing the old geometry API can still load when shadows are stripped.
export function prepareGeometryPointShadowField (): Promise<null> { return Promise.resolve(null); }
export const createPointShadowField = null;
export const capturePointShadowScene = null;
export const trackPointLight = null;
