/*
 Copyright (c) 2018-2023 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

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

// Native TS rewrites even type imports from pal/worker to a factory-only backend.
// Keep this mirror in sync with the standalone, augmentable @types/pal/worker.d.ts.
// tests/scripts/pal-worker-types.test.cjs checks both with and without a PAL package.
export interface IWorker {
    postMessage (message: any, transfer?: Transferable[]): void;
    onMessage (listener: (res: any) => void): void;
    onError (listener: (err: any) => void): void;
    terminate (): void;
}

export interface IWorkerDiagnosis {
    ready: boolean;
    version: 0 | 1 | 2;
    reason: string;
}

export interface IWorkerBackend {
    readonly concurrencyLimit: number;
    readonly supportsTransfer: boolean;
    readonly supportsSharedArrayBuffer: boolean;
    readonly supportsFunctionWorker: boolean;
    readonly capabilityReason: string;
    createScriptWorker (path: string): IWorker;
    diagnose (path: string): IWorkerDiagnosis;
}

export interface IPlatformWorkerBackend extends IWorkerBackend {
    readonly supportsStandardWorker: boolean;
    readonly scriptFailureHint: string;
    resolveScriptWorker (path: string): IWorkerResolution;
    readonly hardwareConcurrency: number;
    readonly scriptFallback: IPlatformWorkerBackend | null;
    createFunctionWorker (fn: (...args: any[]) => any): IWorker | null;
}

export interface IWorkerResolution {
    backend: IPlatformWorkerBackend | null;
    diagnosis: IWorkerDiagnosis;
    warnOnFailure: boolean;
}

export interface IWorkerCapabilities {
    supportsStandardWorker: boolean;
    available: boolean;
    parallel: boolean;
    concurrencyLimit: number;
    supportsTransfer: boolean;
    supportsSharedArrayBuffer: boolean;
    supportsFunctionWorker: boolean;
    reason: string;
}
