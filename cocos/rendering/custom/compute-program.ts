/* Copyright (c) 2026 Xiamen Yaji Software Co., Ltd. */

import { PipelineBindPoint, PipelineStateInfo, ShaderStageFlagBit } from '../../gfx';
import type { DescriptorSetLayout, Device, PipelineLayout, PipelineState, Shader, ShaderInfo } from '../../gfx';
import type { MacroRecord } from '../../render-scene/core/pass-utils';
import type { ProgramLibrary } from './private';

export interface ComputeProgram {
    readonly pipeline: PipelineState;
    readonly shaderInfo: Pick<ShaderInfo, 'blocks' | 'buffers'>;
    readonly setLayouts: readonly DescriptorSetLayout[];
}

type ComputeLibrary = Pick<ProgramLibrary, 'getProgramVariant' | 'getPipelineLayout' | 'getShaderInfo'>;

const programs = new WeakMap<Device, WeakMap<Shader, WeakMap<PipelineLayout, ComputeProgram>>>();

export function getWebComputeProgram (
    library: ComputeLibrary,
    device: Device,
    phaseID: number,
    name: string,
    defines: MacroRecord,
): ComputeProgram | null {
    // The web program library merges pipeline macros into the supplied record.
    const variant = library.getProgramVariant(device, phaseID, name, { ...defines });
    const shader = variant?.shader;
    if (!shader || shader.stages.length !== 1 || shader.stages[0].stage !== ShaderStageFlagBit.COMPUTE) return null;

    const layout = library.getPipelineLayout(device, phaseID, name);
    if (!layout) return null;
    let shaders = programs.get(device);
    if (!shaders) {
        shaders = new WeakMap();
        programs.set(device, shaders);
    }
    let layouts = shaders.get(shader);
    if (!layouts) {
        layouts = new WeakMap();
        shaders.set(shader, layouts);
    }
    const cached = layouts.get(layout);
    if (cached) return cached;

    const info = new PipelineStateInfo(shader, layout);
    info.bindPoint = PipelineBindPoint.COMPUTE;
    const pipeline = device.createPipelineState(info);

    const program = { pipeline, shaderInfo: library.getShaderInfo(phaseID, name), setLayouts: layout.setLayouts };
    layouts.set(layout, program);
    return program;
}
