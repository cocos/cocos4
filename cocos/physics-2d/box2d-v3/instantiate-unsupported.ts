export function waitForBox2D3 (): Promise<void> {
    return Promise.reject(new Error('Box2D v3 is currently available only in Web builds.'));
}
