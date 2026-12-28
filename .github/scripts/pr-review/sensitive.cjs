'use strict';

// Conservative screening of GitHub's diff text, including context and deleted lines.
// Skip the whole patch rather than trying to redact fragments of multiline credentials.
const CREDENTIAL_FILE = /(?:^|[\\/])(?:\.(?:aws|docker|kube)[\\/]config|\.env(?:rc)?|\.npmrc|\.netrc|\.pypirc|\.yarnrc|id_(?:rsa|dsa|ecdsa|ed25519)|google-services|googleservice-info)(?:$|[.\\/_-])/i;
const CREDENTIAL_NAME = /(?:^|[.\\/_-])(?:credentials?|secrets?|service[-_]?account)(?:$|[.\\/_-])/i;
const KEY_FILE = /\.env$|\.(?:pem|key|p8|p12|pfx|ppk|jks|keystore|crt|cer|der|kdbx|mobileprovision)(?:$|\.)/i;

const PRIVATE_KEY = /-----(?:BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/i;
const TOKEN = /(?:gh[pousr]_|github_pat_|glpat-|npm_|xox[baprs]-|\bsk-|AIza|AKIA|ASIA)[A-Za-z0-9_-]{12,}|eyJ[\w-]{6,256}\.[\w-]{6,}\.[\w-]{6,}/;
const AUTH = /\bBearer\s+[A-Za-z0-9._~+\/-]{4,}|:\/\/[^\s/:@]+:[^\s/@]+@/i;
const ASSIGNMENT = /(?:pass(?:word|wd|phrase)|secret|token|(?:api|access|private|secret|signing|auth|encryption)[ _-]?key(?:[ _-]?id)?|authorization|密码|密钥|令牌)['"`]?\s*(=(?![=>])|:(?!:)|[：为是])\s*(?=['"`]?[^\s'"`;,{])/gi;
const TYPE = /^(?:string|boolean|number|never|unknown|any)[ \t]*(?:[,;)|}\r\n]|$)/;
// Explanations can quote values in prose without using an assignment operator.
const QUOTED_VALUE = /(?:配置值|密码|口令|凭据|凭证|密钥|令牌|助记词)(?:\s+|(?:改为|设为|为|是|[：:=])\s*)["'“]?[A-Za-z0-9_+./=-]{4,}/;

function sensitiveText (text) {
    if (typeof text !== 'string' || !text) return false;
    if (PRIVATE_KEY.test(text) || TOKEN.test(text) || AUTH.test(text) || QUOTED_VALUE.test(text)) return true;
    // Do not mistake TypeScript declarations such as stringToken: string for credentials.
    for (const match of text.matchAll(ASSIGNMENT)) {
        if (match[1] !== ':' || !TYPE.test(text.slice(match.index + match[0].length))) return true;
    }
    // Padded and unpadded HTTP Basic values encode user:password. "Basic rendering" is ordinary text.
    for (const [, value] of text.matchAll(/\bBasic\s+([A-Za-z0-9+/]{4,})/gi)) {
        const decoded = Buffer.from(value, 'base64');
        if (decoded.includes(0x3a) && decoded.toString('base64').startsWith(value)) return true;
    }
    // Catch opaque unlabelled values while allowing hex commit hashes and ordinary identifiers.
    for (const [word] of text.matchAll(/[A-Za-z0-9]{32,}/g)) {
        if (/[A-Z]/.test(word) && /[a-z]/.test(word) && !/^[a-f0-9]+$/i.test(word)
            && /^(?:\D*\d){4}/.test(word) && /\d[A-Za-z]+\d/.test(word) && new Set(word).size >= 16) return true;
    }
    return false;
}

function sensitiveFile (file) {
    return [file.filename, file.previous_filename].some(path => path && (CREDENTIAL_FILE.test(path)
        || CREDENTIAL_NAME.test(path) || KEY_FILE.test(path) || sensitiveText(path))) || sensitiveText(file.patch);
}

module.exports = { sensitiveFile, sensitiveText };
