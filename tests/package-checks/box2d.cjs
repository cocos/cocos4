const v3 = 'physics-2d-box2d-v3';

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
            files: [/^assets\/box2d\.release\.wasm-[^/]+\.wasm$/],
        },
        {
            enabled: ({ platform, features }) => platform === 'HTML5' && features.includes(v3),
            files: [/^assets\/box2d-v3-[^/]+\.wasm$/],
            // Shared framework code can leak into legacy builds without the backend binary.
            markers: [
                'b2v3_worldCreate', 'contactTuning', 'cc.CapsuleCollider2D', 'ECapsuleDirection2D',
                'joint-break', 'setBreakThresholds', 'onHitEventsChanged', 'setTranslationLocks',
            ],
        },
    ],
    rejectedBuilds: [{
        platform: 'HTML5',
        features: [v3],
        nativeCodeBundleMode: 'asmjs',
        error: /Box2D v3 requires WebAssembly\. Set the native code bundle mode to wasm or both\./,
    }],
};
