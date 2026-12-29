'use strict';

const { createHash, randomBytes, timingSafeEqual } = require('crypto');
const { promises: fs } = require('fs');
const { isAbsolute, relative, resolve, sep } = require('path');
const { encodeProbeBinary } = require('./model-binary');
const { probeAssetFolder } = require('./probe-asset-folder');
const { matchesVolume, validateModel } = require('./validation');

const extensionName = 'neural-probe-model';
const maxBytes = 16 * 1024 * 1024;
const maxPendingSaves = 32;
const token = randomBytes(32).toString('hex');
let pendingSaves = 0;
let saveTail = Promise.resolve();

class RequestError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function isLocalRequest(req, requireOrigin) {
    const { host, origin } = req.headers;
    const remote = req.socket?.remoteAddress;
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host)
        || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)
        || req.headers['sec-fetch-site'] === 'cross-site') { return false; }
    const protocol = req.socket.encrypted ? 'https' : 'http';
    return origin === `${protocol}://${host}` || (!requireOrigin && origin === undefined);
}

function hasToken(req) {
    const supplied = req.headers['x-neural-probe-token'];
    return typeof supplied === 'string' && /^[a-f0-9]{64}$/.test(supplied)
        && timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
}

function reply(res, status, value) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(JSON.stringify(value));
}

async function readJson(req) {
    const size = Number(req.headers['content-length']);
    if (size > maxBytes) { throw new RequestError(413, 'The neural probe model exceeds the preview upload limit.'); }
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) { return req.body; }

    let bytes = 0;
    const chunks = [];
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
        const chunk = Buffer.from(req.body);
        bytes = chunk.length;
        chunks.push(chunk);
    } else {
        for await (const chunk of req) {
            bytes += chunk.length;
            if (bytes <= maxBytes) { chunks.push(chunk); }
        }
    }
    if (bytes > maxBytes) { throw new RequestError(413, 'The neural probe model exceeds the preview upload limit.'); }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new RequestError(400, 'The preview request must contain a JSON model.');
    }
}

function parseReceiver(request) {
    const ids = ['sceneUuid', 'nodeUuid', 'componentUuid'];
    if (!request || !ids.every((key) => typeof request[key] === 'string' && /^[a-zA-Z0-9_+/$-]{10,64}$/.test(request[key]))) {
        throw new RequestError(400, 'A scene, node and NeuralProbeVolume identifier are required.');
    }
    const { sceneUuid, nodeUuid, componentUuid } = request;
    return { sceneUuid, nodeUuid, componentUuid };
}

async function inspectVolume(receiver) {
    const target = await Editor.Message.request('scene', 'execute-scene-script', {
        name: extensionName,
        method: 'inspectVolume',
        args: [receiver],
    });
    if (!target || target.index < 0) {
        throw new RequestError(409, 'The target NeuralProbeVolume is no longer in the open Creator scene.');
    }
    return target;
}

async function verifySourceKeys(receiver, model) {
    const expected = model.models.filter((item) => item.sourceKey !== undefined)
        .map((item) => [item.lightKind ?? 'omni', item.sourceKey]);
    if (!expected.length) { return; }

    const current = await Editor.Message.request('scene', 'execute-scene-script', {
        name: extensionName,
        method: 'inspectSourceKeys',
        args: [{ ...receiver, kinds: expected.map(([kind]) => kind) }],
    });
    if (!Array.isArray(current)) {
        throw new RequestError(409, 'Creator could not verify the neural probe training source in the open scene.');
    }
    const keys = new Map(current);
    if (expected.some(([kind, key]) => key !== keys.get(kind))) {
        throw new RequestError(409, 'The saved scene no longer matches the probe training source. Reopen preview and train again.');
    }
}

function isChild(path, parent) {
    const remainder = relative(parent, path);
    return remainder && !isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith(`..${sep}`);
}

async function resolveFolder(sceneUuid, boundUuid) {
    // Resolve both locations in the editor. The preview request cannot choose a write path.
    const scene = await Editor.Message.request('asset-db', 'query-asset-info', sceneUuid);
    const bound = boundUuid && await Editor.Message.request('asset-db', 'query-asset-info', boundUuid);
    const folder = probeAssetFolder(scene?.url, bound?.url);
    if (!folder) throw new RequestError(409, 'Save the scene under the project assets folder before saving the model.');
    const assetsRoot = await fs.realpath(resolve(Editor.Project.path, 'assets'));
    if (folder === 'db://assets') return { folder, folderPath: assetsRoot };
    const info = await Editor.Message.request('asset-db', 'query-asset-info', folder);
    if (!info) {
        const parent = folder.slice(0, folder.lastIndexOf('/'));
        const path = parent === 'db://assets' ? assetsRoot : await Editor.Message.request('asset-db', 'query-path', parent);
        const physicalParent = path && await fs.realpath(path);
        if (!physicalParent || (physicalParent !== assetsRoot && !isChild(physicalParent, assetsRoot))) {
            throw new RequestError(409, 'The model directory must be inside the project assets folder.');
        }
        await Editor.Message.request('asset-db', 'create-asset', folder, null);
    }
    const folderPath = await Editor.Message.request('asset-db', 'query-path', folder);
    const physicalFolder = folderPath && await fs.realpath(folderPath);
    if (!physicalFolder || !isChild(physicalFolder, assetsRoot)) {
        throw new RequestError(409, 'The NeuralProbeModels folder is unavailable in this project.');
    }
    return { folder, folderPath: physicalFolder };
}

function fingerprint(content) {
    return createHash('sha256').update(content).digest('hex');
}

async function storeModel(receiver, model, { supportsBinary: binary, boundUuid }) {
    const { folder, folderPath } = await resolveFolder(receiver.sceneUuid, boundUuid);
    const owner = { sceneUuid: receiver.sceneUuid, componentUuid: receiver.componentUuid };
    const data = { format: model.format, models: model.models, owner };
    const content = binary ? Buffer.from(encodeProbeBinary(data)) : JSON.stringify(data);
    const name = fingerprint(JSON.stringify(owner)).slice(0, 32);
    const suffix = fingerprint(content).slice(0, 24);

    const newUrl = `${folder}/${name}-${suffix}.${binary ? 'bin' : 'json'}`;

    // Keep an identical legacy asset when present. New content never overwrites a bound model.
    for (const url of binary ? [newUrl] : [`${folder}/${name}.json`, newUrl]) {
        const info = await Editor.Message.request('asset-db', 'query-asset-info', url);
        if (!info) {
            if (url === newUrl) {
                const created = await Editor.Message.request('asset-db', 'create-asset', url, content, { overwrite: false, rename: false });
                if (created?.uuid) { return { uuid: created.uuid, url }; }
                throw new RequestError(409, 'Creator could not create the model asset.');
            }
            continue;
        }

        const path = await Editor.Message.request('asset-db', 'query-path', url);
        const physicalPath = path && await fs.realpath(path);
        if (physicalPath && isChild(physicalPath, folderPath) && (await fs.readFile(physicalPath)).equals(Buffer.from(content))) {
            return { uuid: info.uuid, url };
        }
    }
    throw new RequestError(409, 'The managed model asset filenames are already in use.');
}

async function requireCleanScene() {
    if (await Editor.Message.request('scene', 'query-dirty')) {
        throw new RequestError(409, 'Creator has unsaved scene edits. Save those changes before saving a preview model.');
    }
}

function setBinding(receiver, target, uuid, type) {
    const property = {
        uuid: receiver.nodeUuid,
        path: `__comps__.${target.index}.${target.supportsBinary ? 'modelFile' : 'modelAsset'}`,
        record: false,
    };
    if (!uuid) return Editor.Message.request('scene', 'reset-property', property);
    return Editor.Message.request('scene', 'set-property', {
        ...property,
        dump: { type: type || (target.supportsBinary ? 'cc.BufferAsset' : 'cc.JsonAsset'), value: { uuid } },
    });
}

async function restoreBinding(receiver, attemptedUuid, previous) {
    // Cancel only discards history. Resolve the component again in case the user reordered or rebound it.
    const current = await inspectVolume(receiver);
    if (current.boundUuid !== attemptedUuid || current.supportsBinary !== previous.supportsBinary) return;
    await setBinding(receiver, current, previous.boundUuid, previous.boundType);
    if ((await inspectVolume(receiver)).boundUuid !== previous.boundUuid) {
        throw new RequestError(409, 'Creator could not restore the previous model. Check the volume before saving.');
    }
}

async function saveModel(receiver, model) {
    const initial = { ...await inspectVolume(receiver) };
    if (!validateModel(model, initial)) {
        throw new RequestError(400, 'The trained model is invalid or does not match the volume currently open in Creator.');
    }

    await requireCleanScene();
    await verifySourceKeys(receiver, model);
    const asset = await storeModel(receiver, model, initial);
    const target = await inspectVolume(receiver);
    if (target.boundUuid !== initial.boundUuid || !matchesVolume(model, target)) {
        throw new RequestError(409, 'The volume was edited while the preview was saving.');
    }
    await verifySourceKeys(receiver, model);
    await requireCleanScene();
    if (target.boundUuid === asset.uuid) { return asset; }

    // Auto recordings may close at the end of the frame, before the asynchronous save completes.
    const undoId = await Editor.Message.request('scene', 'begin-recording', receiver.nodeUuid, { auto: false });
    let bindingAttempted = false;
    try {
        await requireCleanScene();
        const current = await inspectVolume(receiver);
        if (current.supportsBinary !== initial.supportsBinary || current.boundUuid !== initial.boundUuid || !matchesVolume(model, current)) {
            throw new RequestError(409, 'The volume was edited while the preview was saving.');
        }
        bindingAttempted = true;
        const updated = await setBinding(receiver, current, asset.uuid);
        if (updated === false || (await inspectVolume(receiver)).boundUuid !== asset.uuid) {
            throw new RequestError(409, 'Creator could not bind the model to the target NeuralProbeVolume.');
        }
        const saved = await Editor.Message.request('scene', 'save-scene');
        if (saved === false || (!saved && await Editor.Message.request('scene', 'query-dirty'))) {
            throw new RequestError(409, 'Creator could not save the scene. The imported asset is still available.');
        }
    } catch (error) {
        try {
            if (bindingAttempted) await restoreBinding(receiver, asset.uuid, initial);
        } finally {
            if (undoId) { await Editor.Message.request('scene', 'cancel-recording', undoId); }
        }
        throw error;
    }
    if (undoId) { await Editor.Message.request('scene', 'end-recording', undoId); }
    return asset;
}

function enqueueSave(task) {
    if (pendingSaves >= maxPendingSaves) { throw new RequestError(429, 'The Creator preview model save queue is full.'); }
    ++pendingSaves;
    // Both the asset and scene writes must finish before the next component is bound.
    const save = saveTail.then(task).finally(() => { --pendingSaves; });
    saveTail = save.catch(() => {});
    return save;
}

const routes = {
    get: [{
        url: '/neural-probe-model/session',
        async handle(req, res) {
            if (!isLocalRequest(req, false)) {
                reply(res, 403, { error: 'Local Creator preview required.' });
                return;
            }
            reply(res, 200, { token, sourceKeyVersion: 1 });
        },
    }],
    post: [{
        url: '/neural-probe-model/save',
        async handle(req, res) {
            if (!isLocalRequest(req, true) || !hasToken(req)) {
                reply(res, 403, { error: 'Local Creator preview session required.' });
                return;
            }
            try {
                await enqueueSave(async () => {
                    if (res.destroyed) { return; }
                    const request = await readJson(req);
                    if (res.destroyed) { return; }
                    const receiver = parseReceiver(request);
                    const asset = await saveModel(receiver, request.model);
                    if (!res.destroyed) { reply(res, 200, asset); }
                });
            } catch (error) {
                if (!(error instanceof RequestError)) { console.error('[neural-probe-model]', error); }
                if (!res.destroyed) { reply(res, error.status || 500, {
                    error: error instanceof RequestError ? error.message : 'Creator could not save the neural probe model.',
                }); }
            }
        },
    }],
};

module.exports = routes;
Object.defineProperty(routes, 'default', { value: routes });
