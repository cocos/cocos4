import { bakeAutomaticProbeCorrection } from './auto-probe-correction.mjs';

self.onmessage = ({ data }) => {
    try {
        const result = bakeAutomaticProbeCorrection(data.snapshot, data.models, data.lights, data.options, (phase, fraction) => {
            self.postMessage({ type: 'progress', phase, fraction });
        });
        self.postMessage({ type: 'result', result });
    } catch (error) {
        self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
};
