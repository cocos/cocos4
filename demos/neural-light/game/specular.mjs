// Extend the standalone demo's legacy builtin-standard fixture. Creator's
// standard materials and the production engine shader chunks are untouched.
const localProbe = `
#if CC_USE_LIGHT_PROBE && !USE_INSTANCING
layout(set = 2, binding = 6, std140) uniform CCSH {
    vec4 cc_sh_linear_const_r;
    vec4 cc_sh_linear_const_g;
    vec4 cc_sh_linear_const_b;
    vec4 cc_sh_quadratic_r;
    vec4 cc_sh_quadratic_g;
    vec4 cc_sh_quadratic_b;
    vec4 cc_sh_quadratic_a;
};

// Model.updateSHUBOs packs the Lambert-convolved field / PI. Recover
// its independent SH bands so diffuse and glossy use the same spatial sample.
vec3 EvaluateNeuralProbe(vec3 direction, vec2 bandWeight) {
    vec3 axial = vec3(cc_sh_quadratic_r.z, cc_sh_quadratic_g.z, cc_sh_quadratic_b.z);
    vec3 constantPart = vec3(cc_sh_linear_const_r.w, cc_sh_linear_const_g.w, cc_sh_linear_const_b.w) + axial / 3.0;
    vec3 firstBand = vec3(dot(cc_sh_linear_const_r.xyz, direction),
                         dot(cc_sh_linear_const_g.xyz, direction),
                         dot(cc_sh_linear_const_b.xyz, direction));
    vec4 product = vec4(direction.x * direction.y, direction.y * direction.z,
                        direction.z * direction.z - 1.0 / 3.0, direction.z * direction.x);
    vec3 secondBand = vec3(dot(cc_sh_quadratic_r, product), dot(cc_sh_quadratic_g, product),
                          dot(cc_sh_quadratic_b, product))
                    + cc_sh_quadratic_a.rgb * (direction.x * direction.x - direction.y * direction.y);
    return max(vec3(0.0), constantPart + firstBand * bandWeight.x + secondBand * bandWeight.y);
}

vec3 EvaluateNeuralReflection(vec3 normal, vec3 view, float roughness) {
    vec3 reflection = normalize(reflect(-view, normal));
    float width = roughness * roughness;
    // Undo the Lambert convolution (2/3 and 1/4) in bands 1 and 2, then
    // apply a normalized directional blur whose width grows with roughness.
    vec2 bandWeight = vec2(1.5, 4.0) * exp(-vec2(2.0, 6.0) * width);
    return EvaluateNeuralProbe(reflection, bandWeight);
}
#endif
`;

const probeLighting = `
#if CC_USE_LIGHT_PROBE && !USE_INSTANCING
    vec3 probeDiffuse = EvaluateNeuralProbe(N, vec2(1.0)) * diffuse * neuralRelightControl.x;
    vec3 probeSpecular = EvaluateNeuralReflection(N, V, s.roughness) * specular * neuralRelightControl.y;
    finalColor += (probeDiffuse + probeSpecular) * s.occlusion;
#endif
`;

function insertAfter(source, anchor, code) {
    if (!source.includes(anchor)) throw new Error(`The standalone standard effect is missing: ${anchor}`);
    return source.replace(anchor, `${anchor}\n${code}`);
}

/**
 * Register the existing Cocos local SH block and add the two probe response
 * terms only to the base shading path, outside the forward-add light pass.
 */
export function adaptSponzaLightProbeEffect(effect) {
    if (effect.name !== 'builtin-standard') return effect;
    const standard = effect.shaders.find((shader) => shader.name === 'standard|standard-vs|standard-fs');
    if (!standard) throw new Error('The standalone standard forward shader is missing.');
    standard.defines.push({ name: 'CC_USE_LIGHT_PROBE', type: 'boolean' });
    standard.builtins.locals.blocks.push({
        name: 'CCSH',
        defines: ['CC_USE_LIGHT_PROBE', '!USE_INSTANCING'],
    });

    const constants = standard.blocks.find((block) => block.name === 'Constants');
    const vec4 = constants?.members.find((member) => member.name === 'emissiveScaleParam')?.type;
    if (!vec4) throw new Error('The standalone standard material uniform block is missing.');
    constants.members.push({ name: 'neuralRelightControl', type: vec4, count: 1 });
    for (const technique of effect.techniques) {
        for (const pass of technique.passes) {
            if (pass.program === standard.name && pass.properties) {
                pass.properties.neuralRelightControl = { type: vec4, value: [1, 1, 0, 0] };
            }
        }
    }

    for (const stage of ['vert', 'frag']) {
        standard.glsl4[stage] = insertAfter(standard.glsl4[stage], 'vec4 emissiveScaleParam;', 'vec4 neuralRelightControl;');
    }
    // Use whole function and assignment anchors to fail fast if the legacy
    // fixture is later replaced by a differently structured shader.
    standard.glsl4.frag = insertAfter(standard.glsl4.frag, 'vec4 emissiveScaleParam;\nvec4 neuralRelightControl;\n};', localProbe);
    standard.glsl4.frag = insertAfter(
        standard.glsl4.frag, 'finalColor += ambDiff.rgb * cc_ambientSky.w * diffuse * s.occlusion;', probeLighting,
    );
    return effect;
}
