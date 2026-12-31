import { JSB, MINIGAME, RUNTIME_BASED, ENABLE_PROBE_TRAINER, PROBE_INFERENCE_ONLY, WECHAT } from 'internal:constants';
import { minigame } from 'pal/minigame';
import { createWebWorkerFromSource, createWorker, getWorkerCapabilities } from '../../../misc/worker';
import type { IWorker } from '../../../misc/worker';
import { neuralProbeOcclusionWorkerSource, neuralProbeRuntimeWorkerSource, neuralProbeWorkerSource } from '../neural/worker-source';

export const usesPackagedGeometryWorker = WECHAT && MINIGAME;

interface ProbeWorkerSession {
    onMessage?: Parameters<IWorker['onMessage']>[0];
    onError?: Parameters<IWorker['onError']>[0];
}

/** WeChat V1 allows one Worker. Keep each volume and receiver in a separate logical session. */
class PackagedProbeWorker {
    private readonly sessions = new Map<number, ProbeWorkerSession>();
    private nextId = 0;
    private resumeTimer: ReturnType<typeof setTimeout> | null = null;

    constructor (private readonly worker: IWorker, private readonly path: string) {
        worker.onMessage((message?: { probeSession: number; payload: unknown } | { probeGeometrySlice: true }) => {
            if (!message) return;
            if ('probeGeometrySlice' in message) {
                if (!this.sessions.size || this.resumeTimer !== null) return;
                this.resumeTimer = setTimeout(() => {
                    this.resumeTimer = null;
                    if (!this.sessions.size) return;
                    try {
                        worker.postMessage({ probeGeometrySlice: true });
                    } catch (error) {
                        this.fail(error);
                    }
                }, 4);
                return;
            }
            this.sessions.get(message.probeSession)?.onMessage?.(message.payload);
        });
        worker.onError((error) => this.fail(error));
    }

    public connect (): IWorker {
        const probeSession = ++this.nextId;
        const session: ProbeWorkerSession = {};
        this.sessions.set(probeSession, session);
        return {
            postMessage: (payload, transfer): void => {
                if (!this.sessions.has(probeSession)) throw new Error('The packaged neural probe Worker session is closed.');
                this.worker.postMessage({ probeSession, payload }, transfer);
            },
            onMessage: (listener): void => { session.onMessage = listener; },
            onError: (listener): void => { session.onError = listener; },
            terminate: (): void => {
                if (!this.sessions.delete(probeSession)) return;
                if (!this.sessions.size) {
                    this.close();
                    return;
                }
                try {
                    this.worker.postMessage({ probeSession, release: true });
                } catch (error) {
                    this.fail(error);
                }
            },
        };
    }

    private fail (error: unknown): void {
        const pending = Array.from(this.sessions.values());
        this.sessions.clear();
        try {
            this.close();
        } catch {
            // Some mini-game runtimes report the failure after they have killed the Worker.
        }
        for (const session of pending) session.onError?.(error);
    }

    private close (): void {
        if (packagedWorkers.get(this.path) !== this) return;
        if (this.resumeTimer !== null) clearTimeout(this.resumeTimer);
        this.resumeTimer = null;
        packagedWorkers.delete(this.path);
        this.worker.terminate();
    }
}

const packagedWorkers = new Map<string, PackagedProbeWorker>();
const defaultWorkerPath = 'workers/neural-probe.js';

// Old scenes serialize the default path. Resolve it and automatic shadows from the
// same main-package file, even when the Worker itself lives in a subpackage.
function readPackagedWorkerPath (): string {
    try {
        const fs = minigame.getFileSystemManager() as { readFileSync (path: string, encoding: string): string };
        const { generatedBy, path } = JSON.parse(fs.readFileSync('cc-neural-probe-worker.json', 'utf8'));
        if (generatedBy === 'scripts/build-neural-probe-worker.cjs'
            && typeof path === 'string' && path.endsWith('/neural-probe.js') && !/[\\:]/.test(path)
            && path.split('/').every((part) => part && part !== '.' && part !== '..')) return path;
    } catch {
        // Older packages have no generated path file.
    }
    return defaultWorkerPath;
}

let packagedWorkerPath: string | undefined;

export function supportsGeometryProbeWorker (): boolean {
    if (JSB) return false;
    if (usesPackagedGeometryWorker) return getWorkerCapabilities().available;
    return !MINIGAME && !RUNTIME_BASED && typeof Worker === 'function';
}

/** Share one physical Worker on WeChat, with independent lifetime and messages per solver. */
export function openPackagedProbeWorker (scriptPath = defaultWorkerPath): IWorker {
    const path = scriptPath === defaultWorkerPath ? (packagedWorkerPath ??= readPackagedWorkerPath()) : scriptPath;
    let worker = packagedWorkers.get(path);
    if (!worker) {
        worker = new PackagedProbeWorker(createWorker(path), path);
        packagedWorkers.set(path, worker);
    }
    return worker.connect();
}

export function openProbeWorker (path = defaultWorkerPath): IWorker {
    if (usesPackagedGeometryWorker) return openPackagedProbeWorker(path);
    if (MINIGAME || RUNTIME_BASED) return createWorker(path);
    if (JSB) throw new Error('Probe Workers are not supported on native platforms.');
    if (PROBE_INFERENCE_ONLY) return createWebWorkerFromSource(neuralProbeOcclusionWorkerSource);
    return createWebWorkerFromSource(ENABLE_PROBE_TRAINER ? neuralProbeWorkerSource : neuralProbeRuntimeWorkerSource);
}
