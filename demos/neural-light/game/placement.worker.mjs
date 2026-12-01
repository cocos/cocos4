import { learnProbePlacement } from './placement.mjs';
import { samplePilotField, trainSceneModel } from './train.worker.mjs';

globalThis.addEventListener('message', ({ data }) => {
    if (data.type !== 'train-volume') return;
    const { requestId, scene, placement, options } = data;
    const send = (payload, transfer) => globalThis.postMessage({ requestId, ...payload }, transfer);
    try {
        send({ type: 'progress', phase: 'placement', fraction: 0 });
        const started = performance.now();
        const { positions, stats } = learnProbePlacement(scene, placement, samplePilotField);
        const placementMs = performance.now() - started;
        send({ type: 'progress', phase: 'placement', fraction: 1 });
        const artifact = trainSceneModel(
            { ...scene, probes: positions.map(position => ({ position })) },
            options,
            (phase, fraction) => send({ type: 'progress', phase, fraction }),
        );
        artifact.placement = { positions, stats, placementMs };
        send({ type: 'result', artifact }, [artifact.weights.buffer]);
    } catch (error) {
        send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
});
