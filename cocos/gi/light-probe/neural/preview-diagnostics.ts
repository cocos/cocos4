/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

import { warn } from '../../../core';
import type { NeuralProbeVolume } from '../neural-probe-volume';

const panelName = 'data-neural-probe-diagnostics';

export function removeProbeDiagnostics (entry: HTMLElement | null): void {
    const panel = entry?.parentElement;
    entry?.remove();
    if (panel && !panel.childElementCount) panel.remove();
}

export function drawProbeDiagnostics (volume: NeuralProbeVolume, entry: HTMLElement | null): HTMLElement | null {
    if (typeof window === 'undefined' || !window.document?.body) return null;
    const { document } = window;
    if (!entry?.isConnected) {
        let panel = document.querySelector(`[${panelName}]`);
        if (!panel) {
            panel = document.createElement('div');
            panel.setAttribute(panelName, '');
            panel.setAttribute('style', 'position:fixed;right:12px;bottom:12px;z-index:10000;max-width:min(420px,90vw);pointer-events:none');
            document.body.appendChild(panel);
        }
        entry = document.createElement('div');
        entry.dataset.volume = volume.uuid;
        entry.setAttribute('style', 'margin-top:4px;padding:8px 10px;background:#142332eb;color:#fff;white-space:pre-wrap;font:12px/1.45 monospace');
        const text = document.createElement('div');
        const retrain = document.createElement('button');
        retrain.type = 'button';
        retrain.textContent = 'Retrain and Save';
        retrain.style.pointerEvents = 'auto';
        retrain.style.marginTop = '6px';
        retrain.addEventListener('click', () => {
            retrain.disabled = true;
            volume.retrain().catch(warn);
        });
        entry.append(text, retrain);
        panel.appendChild(entry);
    }

    const state = volume.runtimeState;
    const asset = state?.modelSource === 'asset' ? (volume.modelAsset?.name || volume.modelAsset?.uuid) : state?.editorAsset?.url;
    const source = state?.modelSource === 'cache' ? 'cached training'
        : state?.modelSource === 'trained' ? 'current training' : state?.modelSource === 'asset' ? 'saved model' : '';
    const status = state?.phase ?? (!volume.modelAsset && !volume.autoTrain ? 'inactive · no model, Auto Train off' : 'waiting');
    const lights = volume.getContributingLights().map((light) => {
        const { node, color: { r, g, b } } = light;
        const { x, y, z } = node.worldPosition;
        const flux = 'luminousFlux' in light && (light as typeof light & { luminousFlux: unknown }).luminousFlux;
        const strength = typeof flux === 'number' ? ` · ${Math.round(flux).toLocaleString()} lm` : '';
        return `${node.name} (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}) · RGB ${r}, ${g}, ${b}${strength}`;
    });
    const scene = volume.node.scene;
    const receiver = volume.diagnosticReceiver;
    const models = scene?.renderScene?.models ?? [];
    const knownOwners = new Map(scene?.getComponentsInChildren(volume.constructor as typeof NeuralProbeVolume)
        .map((candidate) => [candidate.uuid, candidate.node.name]) ?? []);
    const receivers = models.filter(({ node, enabled }) => enabled && node
        && (!receiver || node === receiver || node.isChildOf(receiver)));
    const active = receivers.filter((model) => model.getActiveNeuralProbeOwner() === volume.uuid);
    const visible = receiver ? receivers : active;
    const lines = visible.slice(0, 6).map((model) => {
        const owner = model.getActiveNeuralProbeOwner();
        const name = owner ? (knownOwners.get(owner) ?? owner) : 'no neural probe';
        return `  ${model.node?.name ?? '?'} ← ${name}`;
    });
    if (visible.length > lines.length) lines.push(`  +${visible.length - lines.length} more`);
    if (receiver && !visible.length) lines.push('  No rendered mesh under this node');
    const text = entry.firstElementChild!;
    const retrain = entry.lastElementChild as HTMLButtonElement;
    text.textContent = [
        `Probe volume: ${volume.node.name} · priority ${volume.priority} · gain ${volume.indirectIntensity}`,
        `Model: ${asset ?? (source || '—')}`,
        `Status: ${status}${state?.error ? ` · ${state.error}` : ''}`,
        ...(state?.modelNotice ? [state.modelNotice] : []),
        `Lights: ${lights.join(', ') || '—'}`,
        `Receivers: ${active.length}${receiver ? ` / ${receivers.length} under ${receiver.name}` : ''}`,
        ...lines,
        ...(state?.missingLightKinds?.length ? [`Missing light models: ${state.missingLightKinds.join(', ')}`] : []),
        ...(state?.editorSaveError ? [`Creator save: ${state.editorSaveError}`] : []),
    ].join('\n');
    retrain.hidden = !state?.modelNotice && !state?.editorSaveError;
    retrain.disabled = !['ready', 'stale', 'error', 'idle'].includes(status);
    return entry;
}
