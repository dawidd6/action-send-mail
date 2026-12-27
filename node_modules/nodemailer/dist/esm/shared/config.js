// The options of the transports: what type each one has, where it may be set and which value
// is the safe one. Internal, not a part of the public API. Everything that reads the
// configuration of a transport goes through resolveTransportOptions() or normalizeOptions()
// in ./index.ts, which use the tables and rules in here.
import { isProtoKey, copyOwnKeys } from './objects.js';
const rules = (list) => new Map(Object.entries(list));
const ANY = { type: 'any' };
const BOOLEAN = { type: 'boolean' };
const URL_ANY = { type: 'any', url: true };
const URL_BOOLEAN = { type: 'boolean', url: true };
const URL_NUMBER = { type: 'number', url: true };
const URL_STRING = { type: 'string', url: true };
const SAFE_ON = { type: 'boolean', url: true, safe: true };
const SAFE_OFF = { type: 'boolean', url: true, safe: false };
// A connection url often comes from a less trusted place than the code that uses it, a
// settings form for example. Only a plain connection setting may have `url` here, never one
// that selects a transport, names a program or leads the connection somewhere else. A url
// could run a program before: ?sendmail=true&path=/bin/sh&args=... (GHSA-7pv9-32cg-2c45)
const OPTIONS = rules({
    // connection
    host: URL_STRING,
    port: URL_NUMBER,
    secure: SAFE_ON,
    service: URL_STRING,
    name: URL_STRING,
    localAddress: URL_STRING,
    proxy: URL_STRING,
    lmtp: URL_BOOLEAN,
    allowInternalNetworkInterfaces: URL_BOOLEAN,
    connectionTimeout: URL_NUMBER,
    greetingTimeout: URL_NUMBER,
    socketTimeout: URL_NUMBER,
    socketCloseTimeout: { type: 'number', url: true, exact: true },
    dnsTimeout: URL_NUMBER,
    maxResponseSize: { type: 'number' },
    url: ANY,
    secured: BOOLEAN,
    socket: ANY,
    connection: ANY,
    getSocket: ANY,
    // TLS and authentication
    servername: URL_STRING,
    ignoreTLS: SAFE_OFF,
    requireTLS: SAFE_ON,
    opportunisticTLS: SAFE_OFF,
    authMethod: URL_STRING,
    forceAuth: URL_BOOLEAN,
    tls: ANY,
    auth: ANY,
    customAuth: ANY,
    // pool
    pool: URL_BOOLEAN,
    maxConnections: URL_NUMBER,
    maxMessages: URL_NUMBER,
    maxRequeues: URL_NUMBER,
    rateLimit: URL_NUMBER,
    rateDelta: URL_NUMBER,
    // keeps idle connections open when negative
    idleTimeout: { type: 'number', url: true, negative: true },
    // logging
    logger: { type: 'switch', url: true },
    debug: URL_BOOLEAN,
    transactionLog: URL_BOOLEAN,
    component: URL_STRING,
    // messages
    disableFileAccess: SAFE_ON,
    disableUrlAccess: SAFE_ON,
    maxRecipients: URL_NUMBER,
    attachDataUrls: URL_BOOLEAN,
    normalizeHeaderKey: ANY,
    dkim: ANY,
    // other transports
    sendmail: { type: 'switch' },
    path: ANY,
    args: ANY,
    newline: ANY,
    streamTransport: BOOLEAN,
    buffer: BOOLEAN,
    jsonTransport: BOOLEAN,
    skipEncoding: BOOLEAN,
    SES: ANY
});
// The options of tls.connect(). A url may set the ones that take a plain value, but never
// keys like host, port, path or socket, they would lead the connection somewhere else
const TLS_OPTIONS = rules({
    ca: URL_ANY,
    cert: URL_ANY,
    ciphers: URL_STRING,
    crl: URL_ANY,
    dhparam: URL_ANY,
    ecdhCurve: URL_STRING,
    honorCipherOrder: URL_BOOLEAN,
    key: URL_ANY,
    maxVersion: URL_STRING,
    minDHSize: URL_NUMBER,
    minVersion: URL_STRING,
    passphrase: URL_STRING,
    rejectUnauthorized: SAFE_ON,
    secureOptions: URL_NUMBER,
    secureProtocol: URL_STRING,
    servername: URL_STRING,
    sigalgs: URL_STRING,
    allowPartialTrustChain: BOOLEAN,
    ALPNProtocols: ANY,
    checkServerIdentity: ANY,
    lookup: ANY,
    pfx: ANY,
    pskCallback: ANY,
    secureContext: ANY,
    session: ANY,
    timeout: ANY
});
// Listed for the sake of auth objects that inherit their values or have getters for them
const AUTH_OPTIONS = new Map(('type user pass method options service clientId clientSecret refreshToken accessUrl accessToken privateKey expires timeout ' +
    'provisionCallback tls serviceClient serviceRequestTimeout scope component customHeaders requestTimeout customParams')
    .split(' ')
    .map(key => [key, ANY]));
const BOOLEAN_WORDS = new Map([
    ['true', true],
    ['yes', true],
    ['on', true],
    ['1', true],
    ['false', false],
    ['no', false],
    ['off', false],
    ['0', false]
]);
/**
 * Checks if somebody who configured the transporter set an option. The options may be an
 * instance of a class or inherit from other options, so an inherited key counts. What sits on
 * Object.prototype does not, it can only come from a prototype pollution bug elsewhere in the
 * application (GHSA-cmwp-c7pw-77gh)
 *
 * @param options Options object
 * @param key Option name
 * @returns true if the option is set
 */
export const isSet = (options, key) => 
// plugins may keep a plain value in their options, new SendmailTransport('/path') does
!!options &&
    (typeof options === 'object' || typeof options === 'function') &&
    !isProtoKey(key) &&
    (Object.hasOwn(options, key) || (key in options && options[key] !== Object.prototype[key]));
/**
 * Reads an option that isSet() accepts
 *
 * @param options Options object
 * @param key Option name
 * @returns The value, undefined if the option is not set
 */
export const readOption = (options, key) => isSet(options, key) ? options[key] : undefined;
/**
 * Converts a text value to the type of the option. The value itself is never a part of a
 * warning, it may be a secret in the wrong place
 *
 * @param key Option name for the warning
 * @param rule Rule of the option
 * @param text Value to convert
 * @param warnings List to add a warning to
 * @returns The converted value, undefined if there is nothing to set
 */
const readText = (key, rule, text, warnings) => {
    if (rule.type === 'any' || rule.type === 'string') {
        return text;
    }
    const word = text.trim().toLowerCase();
    if (rule.type === 'number') {
        const value = Number(word === 'infinity' ? Infinity : word || NaN);
        if (!Number.isNaN(value)) {
            return value;
        }
        if (word) {
            warnings.push(`Option "${key}" is ignored, its value is not a number`);
        }
        return undefined;
    }
    if (!word || BOOLEAN_WORDS.has(word)) {
        return BOOLEAN_WORDS.get(word);
    }
    if (rule.type === 'switch') {
        return text;
    }
    const value = rule.safe ?? true;
    warnings.push(`Option "${key}" has to be true or false, using ${value}`);
    return value;
};
// A plain assignment would run into an inherited getter that has no setter
const setOwn = (target, key, value) => {
    if (!isProtoKey(key)) {
        Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
    }
};
/**
 * Converts the text values of an options object to the types of the options, and copies
 * inherited values to where a copy of the object keeps them
 *
 * @param source Options object
 * @param known Rules of the options
 * @param prefix Prefix of the option names in warnings
 * @param warnings List to add warnings to
 * @returns The same object if there was nothing to change, otherwise a copy
 */
const normalize = (source, known, prefix, warnings) => {
    let target = source;
    known.forEach((rule, key) => {
        if (!isSet(source, key)) {
            return;
        }
        const value = source[key];
        let result = value;
        if (typeof value === 'string' && !rule.exact) {
            result = readText(prefix + key, rule, value, warnings);
        }
        else if (!prefix && value && typeof value === 'object' && (key === 'tls' || key === 'auth')) {
            result = normalize(value, key === 'tls' ? TLS_OPTIONS : AUTH_OPTIONS, key + '.', warnings);
        }
        if (Object.is(result, value) && Object.prototype.propertyIsEnumerable.call(source, key)) {
            return;
        }
        if (target === source) {
            // the options keep their prototype, a plugin may read a key from it that is not listed here
            target = prefix ? {} : Object.create(Object.getPrototypeOf(source));
            Object.keys(source).forEach(ownKey => setOwn(target, ownKey, source[ownKey]));
        }
        if (result === undefined) {
            // an option that is set to undefined would still count as set
            delete target[key];
        }
        else {
            setOwn(target, key, result);
        }
    });
    return target;
};
/**
 * Brings an options object to the form the transports expect: text like 'false' or '25' is
 * converted to the type of the option, and values from getters or from a parent object
 * become plain keys
 *
 * @param options Options object, not modified
 * @param warnings List to add warnings to
 * @returns The same object if there was nothing to change, otherwise a copy
 */
export const normalizeOptions = (options, warnings) => normalize(options, OPTIONS, '', warnings);
const hideKeys = (options, known) => {
    const polluted = [...known.keys()].filter(key => key in Object.prototype && !isSet(options, key));
    return polluted.length ? Object.assign(copyOwnKeys({}, options), Object.fromEntries(polluted.map(key => [key, undefined]))) : options;
};
/**
 * Hides the options that only a polluted Object.prototype sets from code that reads them as
 * plain properties
 *
 * @param options Options object, not modified
 * @returns The same object if there was nothing to hide, otherwise a copy
 */
export const hidePolluted = (options) => {
    const hidden = hideKeys(options, OPTIONS);
    const { auth } = hidden;
    const hiddenAuth = auth && typeof auth === 'object' ? hideKeys(auth, AUTH_OPTIONS) : auth;
    return hiddenAuth === auth ? hidden : { ...hidden, auth: hiddenAuth };
};
// Points out the option somebody probably meant, or why a url can not set it
const refusal = (key, known, prefix) => {
    const name = JSON.stringify((prefix + key).slice(0, 40));
    if (known.has(key)) {
        return `Option ${name} can not be set in a connection URL, use the options object`;
    }
    const similar = [...known].find(([option, rule]) => rule.url && option.toLowerCase() === key.toLowerCase());
    return `Unknown option ${name} in the connection URL is ignored` + (similar ? `, did you mean "${prefix + similar[0]}"?` : '');
};
/**
 * Reads one parameter of a connection url
 *
 * @param param Name of the query parameter, 'tls.' prefix included
 * @param value Value of the parameter, a list if it was there more than once
 * @param warnings List to add a warning to
 * @returns Value of the option, undefined if the url does not set it
 */
export const readUrlOption = (param, value, warnings) => {
    const prefix = param.startsWith('tls.') ? 'tls.' : '';
    const key = param.slice(prefix.length);
    const known = prefix ? TLS_OPTIONS : OPTIONS;
    const rule = known.get(key);
    if (!rule || !rule.url) {
        warnings.push(refusal(key, known, prefix));
        return undefined;
    }
    if (rule.type === 'any') {
        return value;
    }
    const isBoolean = rule.type === 'boolean' || rule.type === 'switch';
    // '?requireTLS' has no value but can only mean one thing
    if (Array.isArray(value) || (isBoolean && !value.trim())) {
        if (rule.safe !== undefined) {
            return rule.safe;
        }
        warnings.push(`Option "${param}" is ignored, it needs one value`);
        return undefined;
    }
    const result = readText(param, rule, value, warnings);
    // A timer throws for these, in the middle of a connection where nothing catches it
    if (typeof result === 'number' && (!Number.isFinite(result) || (result < 0 && !rule.negative))) {
        warnings.push(`Option "${param}" is ignored, its value is out of range`);
        return undefined;
    }
    if (rule.type === 'switch' && typeof result !== 'boolean') {
        warnings.push(`Option "${param}" is ignored, it has to be true or false`);
        return undefined;
    }
    return result;
};
/**
 * Restores the protections of the options object that the connection url next to it switched
 * off. The url wins for everything else, but it can only make these stricter
 *
 * @param merged Options with the values of the url applied, modified in place
 * @param options Options object given to the transport
 * @returns The merged options
 */
export const keepProtections = (merged, options) => {
    const target = merged;
    const source = options;
    OPTIONS.forEach((rule, key) => {
        if (rule.safe !== undefined && isSet(source, key) && (rule.safe ? source[key] : source[key] === false)) {
            target[key] = source[key];
        }
    });
    // The url may name the server, all other TLS settings of the options object stay
    const tls = isSet(source, 'tls') && source.tls;
    if (tls && typeof tls === 'object' && target.tls !== tls) {
        target.tls = copyOwnKeys({ ...target.tls }, tls, key => {
            const value = tls[key];
            return key === 'servername' || value === undefined || (key === 'rejectUnauthorized' && value === false);
        });
    }
    // 0 stands for no limit
    const limit = isSet(source, 'maxRecipients') ? Number(source.maxRecipients) : 0;
    if (limit > 0 && !(target.maxRecipients > 0 && target.maxRecipients < limit)) {
        target.maxRecipients = source.maxRecipients;
    }
    return merged;
};
