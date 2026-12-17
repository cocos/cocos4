const v3 = 'physics-2d-box2d-v3';
const legacy = ['physics-2d-builtin', 'physics-2d-box2d', 'physics-2d-box2d-wasm', 'physics-2d-box2d-jsb'];

const usesV3 = ({ features }) => features.includes(v3) && !legacy.some((name) => features.includes(name));
const usesV3Wasm = (options) => usesV3(options) && ['HTML5', 'WECHAT', 'BYTEDANCE'].includes(options.platform);

module.exports = {
    artifacts: [
        {
            // A bare package import can otherwise look like a successful size reduction.
            enabled: ({ features }) => features.includes('physics-2d-box2d'),
            markers: ['b2BroadPhase'],
        },
        {
            enabled: ({ features, nativeCodeBundleMode }) =>
                features.includes('physics-2d-box2d-wasm') && nativeCodeBundleMode !== 'asmjs',
            files: [/^assets\/box2d\.release\.wasm(?:-[^/]+)?\.wasm(?:\.br)?$/],
        },
        {
            // Full feature enumeration builds the legacy package. Only a single selection opts in to v3.
            enabled: usesV3Wasm,
            // Subpackages keep the original file name. Brotli adds a .br suffix.
            files: [/^assets\/box2d-v3(?:-[^/]+)?\.wasm(?:\.br)?$/],
            markers: ['b2v3_alloc'],
        },
        {
            enabled: (options) => usesV3(options) && !usesV3Wasm(options),
            markers: ['b2v3jsb'],
        },
        {
            enabled: usesV3,
            // Shared framework code can leak into legacy builds without the backend binary.
            markers: [
                'loadWasmModuleBox2DV3', 'b2v3_worldCreate', 'contactTuning', 'cc.CapsuleCollider2D', 'ECapsuleDirection2D',
                'joint-break', 'setBreakThresholds', 'onHitEventsChanged', 'b2v3_bodySetTranslationLocks',
            ],
        },
    ],
    rejectedBuilds: [{
        platform: 'HTML5',
        features: [v3],
        nativeCodeBundleMode: 'asmjs',
        error: /Box2D v3 requires WebAssembly\. Set the native code bundle mode to wasm or both\./,
    }, {
        platform: 'HTML5',
        features: ['physics-2d-box2d', v3],
        nativeCodeBundleMode: 'wasm',
        error: /Select Box2D v3 alone/,
    }, {
        platform: 'ALIPAY',
        features: [v3],
        nativeCodeBundleMode: 'wasm',
        error: /Box2D v3 is not supported on ALIPAY/,
    }],
};
