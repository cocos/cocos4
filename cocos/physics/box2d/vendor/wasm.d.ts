// Include build-time replacements when checking the default entry point.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./binary.minigame.ts" />
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./binary.asm.ts" />

declare module 'external:../../cocos/physics/box2d/vendor/box2d3*.wasm' {
    const url: string;
    export default url;
}

declare module 'external:../../cocos/physics/box2d/vendor/box2d3.asm.js' {
    const create: import('../box2d-wasm').Box2DFactory;
    export default create;
}
