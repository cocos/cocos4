import type { LoadBinary } from '../box2d-wasm';

export const loadBinary: LoadBinary = () => import('external:../../cocos/physics/box2d/vendor/box2d3-mvp.wasm');
