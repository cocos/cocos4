'use strict';

const fs = require('node:fs');

// Keep both sides on the same toolchain, including fork PRs without repository variables.
const defaultCli = {
    url: 'https://download.cocos.org/CocosSDK/cocos-cli-win-261229134751-0.2.0-beta.5.zip',
    sha256: '285c15edd020f89ee6e3fdedb60c100467ee698c5a6bddf0860b243f8d2d9728',
};

// Accept the publisher's numeric core and optional prerelease. Numeric identifiers have no leading zeroes.
function validVersion (version) {
    if (typeof version !== 'string' || version.length > 256) return false;
    const match = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
    return !!match && match[1].split('.').every(n => Number.isSafeInteger(Number(n)) && !/^0\d/.test(n))
        && !match[2]?.split('.').some(n => /^0\d+$/.test(n));
}

function releaseInfo (url) {
    const match = /^https:\/\/download\.cocos\.org\/CocosSDK\/cocos-cli-win-(\d{12})-([^/]+)\.zip$/.exec(url);
    return match && validVersion(match[2]) ? { build: match[1], version: match[2] } : { build: '', version: '' };
}

function resolveCli ({ url, sha256 } = {}) {
    if (!url && !sha256) return { ...defaultCli, source: 'default', ...releaseInfo(defaultCli.url) };
    // Never combine a partial override with the default archive or digest.
    if (!url || !sha256) return { reason: 'partial-pin' };
    const invalid = { reason: 'invalid-pin' };
    if (!/^[\da-f]{64}$/i.test(sha256) || /[\r\n]/.test(url)) return invalid;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) return invalid;
        return { url: parsed.href, sha256: sha256.toLowerCase(), source: 'manual', ...releaseInfo(parsed.href) };
    } catch {
        return invalid;
    }
}

if (require.main === module) {
    const result = resolveCli({ url: process.env.CLI_URL, sha256: process.env.CLI_SHA256 });
    if (result.reason) console.log('::warning::Mini-game CLI selection failed (' + result.reason + ')');
    for (const [key, value] of Object.entries(result)) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
    }
}

module.exports = { resolveCli, validVersion };
