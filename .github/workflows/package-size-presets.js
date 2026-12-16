const fs = require('node:fs');
const path = require('node:path');

const features2DCommon = [
    "2d",
    "affine-transform",
    "animation",
    "audio",
    "base",
    "dragon-bones",
    "gfx-webgl",
    "gfx-webgl2",
    "graphics",
    "intersection-2d",
    "mask",
    "particle-2d",
    "physics-2d-framework",
    "physics-2d-builtin",
    "physics-2d-box2d",
    "physics-2d-box2d-wasm",
    "profiler",
    "rich-text",
    "spine", // Old version uses 'spine' feature
    "spine-3.8", // New version uses 'spine-xxx' feature
    "tiled-map",
    "tween",
    "ui",
    "ui-skew",
    "video",
    "webview",
];

const features2DEmptyLegacyPipeline = [
    "2d",
    "audio",
    "base",
    "gfx-webgl2",
    "legacy-pipeline",
];

const features2DLegacyPipeline = [...features2DCommon, "legacy-pipeline"];
const features2DNewPipeline = [...features2DCommon, "custom-pipeline", "custom-pipeline-builtin-scripts"];

const excluded = ['vendor-google', 'xr', 'spine-3.8', 'spine-4.2'];
function allFeatures (available, spine) {
    return [...available.filter((feature) => !excluded.includes(feature)), spine];
}

// Keep the existing directory names, including the historical "pipline" spelling.
const wechat = { platform: 'WECHAT', nativeCodeBundleMode: 'wasm', group: 'Wechat (WASM)' };
const all = { title: '(2D + 3D) All', noDeprecatedFeatures: false };

module.exports = [
    {
        ...wechat, ...all, name: 'all',
        features: (available) => allFeatures(available, 'spine-3.8'),
    },
    {
        ...all, name: 'all-web', platform: 'HTML5', group: 'Web (WASM + ASMJS)',
        features: (available, root) => allFeatures(available,
            fs.existsSync(path.join(root, 'cocos/spine/lib/spine-version-4.2.ts')) ? 'spine-4.2' : 'spine-3.8'),
    },
    {
        ...wechat, name: '2d-legacy-pipline', title: '2D All (legacy pipeline)',
        features: features2DLegacyPipeline, noDeprecatedFeatures: true,
    },
    {
        ...wechat, name: '2d-new-pipline', title: '2D All (new pipeline)',
        features: features2DNewPipeline, noDeprecatedFeatures: true,
    },
    {
        ...wechat, name: '2d-empty-legacy-pipline', title: '2D Empty (legacy pipeline)',
        features: features2DEmptyLegacyPipeline, noDeprecatedFeatures: true,
    },
];
