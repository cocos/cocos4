function matchBuiltinBindings(source, pipeline) {
    return source.replace(
        /layout\(set = ([02]), binding = \d+\)(\s+uniform\s+(?:\w+\s+)*(\w+)(?=\s*[{;]))/g,
        (declaration, set, uniform, name) => {
            const layout = set === '0' ? pipeline.globalDescriptorSetLayout : pipeline.localDescriptorSetLayout;
            const binding = layout.layouts[name]?.binding;
            return binding === undefined ? declaration : `layout(set = ${set}, binding = ${binding})${uniform}`;
        },
    );
}

export async function boot(canvas) {
    if (!navigator.gpu) {
        throw new Error('The Cocos 3D demo requires WebGPU. Open it in a WebGPU browser on localhost or HTTPS.');
    }
    if (canvas !== document.getElementById('GameCanvas')
        || !canvas.closest('#Cocos3dGameContainer')?.closest('#GameDiv')) {
        throw new Error('Cocos requires GameDiv > Cocos3dGameContainer > GameCanvas.');
    }

    const engine = new URL('../dist/game-engine/', import.meta.url);
    const [cc, response] = await Promise.all([
        import(new URL('cc.js', engine).href),
        fetch(new URL('builtins.json', engine)),
    ]);
    if (!response.ok) throw new Error(`Failed to load Cocos built-in effects (${response.status}).`);
    const effects = await response.json();
    const { game, Game, gfx, pipeline } = cc;
    // Legacy pipeline metadata carries the signed sampler type but leaves its GFX view dimension
    // unspecified. Set the cube dimensions before WebGPU creates the global/local layouts.
    for (const layout of [pipeline.globalDescriptorSetLayout, pipeline.localDescriptorSetLayout]) {
        for (const descriptor of Object.values(layout.layouts)) {
            if (descriptor.type === gfx.Type.SAMPLER_CUBE) {
                layout.bindings[descriptor.binding].viewDimension = gfx.ViewDimension.TEXCUBE;
            }
        }
    }
    game.once(Game.EVENT_POST_SUBSYSTEM_INIT, () => {
        for (const data of effects) {
            // The test fixture predates reserved CSM/SH slots. Match the shader source's
            // built-in bindings to the layouts the current legacy pipeline actually supplies.
            for (const { glsl4 } of data.shaders) {
                glsl4.vert = matchBuiltinBindings(glsl4.vert, pipeline);
                glsl4.frag = matchBuiltinBindings(glsl4.frag, pipeline);
            }
            const effect = Object.assign(new cc.EffectAsset(), data);
            effect.hideInEditor = true;
            effect.onLoaded();
        }
    });
    await game.init({
        debugMode: cc.DebugMode.ERROR,
        overrideSettings: {
            rendering: { renderMode: gfx.LegacyRenderMode.WEBGPU, customPipeline: false },
            screen: { exactFitScreen: false, frameRate: 60 },
        },
    });

    const { deviceManager } = cc.gfx;
    const device = deviceManager.gfxDevice;
    const swapchain = deviceManager.swapchain;
    if (device.gfxAPI !== cc.gfx.API.WEBGPU || !cc.director.root?.pipeline) {
        throw new Error('Cocos did not initialize its WebGPU render pipeline.');
    }
    for (const [name, color] of [
        ['missing-material', new cc.Color(255, 0, 255, 255)],
        ['missing-effect-material', new cc.Color(255, 255, 0, 255)],
    ]) {
        const material = new cc.Material();
        material.initialize({ effectName: 'builtin-unlit' });
        material.setProperty('mainColor', color);
        cc.builtinResMgr.addAsset(name, material);
    }
    return { cc, game, gfx: cc.gfx, device, swapchain, gpu: device.nativeDevice };
}
