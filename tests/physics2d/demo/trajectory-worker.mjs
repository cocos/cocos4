// WorkerPool script mode loads a classic Worker. Dynamic import shares the demo's predictor.
self.onmessage = async ({ data: { id, args } }) => {
    try {
        const { predictTrajectory } = await import('./trajectory.mjs');
        const value = await predictTrajectory(args[0]);
        self.postMessage({ id, ok: true, value }, [value.points.buffer]);
    } catch (error) {
        self.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
};
