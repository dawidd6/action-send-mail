import * as shared from '../shared/index.js';
import MimeNode from '../mime-node/index.js';
import * as mimeFuncs from '../mime-funcs/index.js';
import { buildListHeader } from './list-headers.js';
// Only an own key counts as already set. `key in obj` also matches every member of
// Object.prototype, which silently drops a transporter default legitimately named
// toString or constructor.
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
// a shallow copy of an attachment or alternative entry, so the message can rewrite its fields.
// Anything that is not a plain entry, such as a stray Buffer or stream, is passed on as it is
const copyEntry = (entry) => entry && typeof entry === 'object' && !Buffer.isBuffer(entry) && typeof entry.pipe !== 'function'
    ? shared.copyOwnKeys({}, entry)
    : entry;
// Custom headers may also be a {key, value} pair or a list of them, see MimeNode.addHeader. Returns
// them keyed by header name, with every value of a repeated header in a list
const keyedHeaders = (headers) => {
    const pair = headers;
    if (!Array.isArray(headers) && !(pair?.key && pair.value)) {
        return (headers || {});
    }
    const values = new Map();
    for (const entry of [].concat(headers)) {
        if (!entry || shared.isProtoKey(entry.key)) {
            continue;
        }
        const list = values.get(entry.key);
        if (list) {
            list.push(entry.value);
        }
        else {
            values.set(entry.key, [entry.value]);
        }
    }
    return Object.fromEntries([...values].map(([key, list]) => [key, list.length > 1 ? list.flat() : list[0]]));
};
export default class MailMessage {
    constructor(mailer, data) {
        this.mailer = mailer;
        this.data = {};
        this.message = null;
        data = data || {};
        const options = mailer.options || {};
        const defaults = mailer._defaults || {};
        shared.copyOwnKeys(this.data, data);
        this.data.headers = this.data.headers || {};
        // Apply defaults. `_defaults` is caller supplied too, it is the second argument of
        // createTransport, so it needs the same treatment as `data` above
        shared.copyOwnKeys(this.data, defaults, key => hasOwn(this.data, key));
        // headers is a special case. Allow setting individual default headers. They go into a copy,
        // the caller may send the same headers object through another transporter
        if (defaults.headers) {
            const headers = shared.copyOwnKeys({}, keyedHeaders(this.data.headers));
            this.data.headers = shared.copyOwnKeys(headers, keyedHeaders(defaults.headers), key => hasOwn(headers, key));
        }
        // A send writes into its attachment and alternative lists: attachDataUrls adds the images
        // it converts and resolveAll replaces each content value with what it read. A list may be
        // the transporter defaults or one array the caller passes to every message, so each
        // message gets its own copy, or the content of one message would reach every later one
        for (const key of ['attachments', 'alternatives']) {
            const list = this.data[key];
            if (list) {
                this.data[key] = Array.isArray(list) ? list.map(copyEntry) : copyEntry(list);
            }
        }
        // force specific keys from transporter options
        ['disableFileAccess', 'disableUrlAccess', 'normalizeHeaderKey', 'maxRecipients'].forEach(key => {
            if (shared.isSet(options, key)) {
                this.data[key] = options[key];
            }
        });
        // The access flags are a sandbox rather than a message field, so `defaults` counts as
        // transporter configuration for them. For a transporter plugin without options it is the
        // only channel there is, and the defaults copy above yields to anything the message
        // already set, which let message data switch the sandbox back off. Closing is one way
        // here, same as in resolveContent below: either side may switch a flag on, neither can
        // switch off what the other closed.
        ['disableFileAccess', 'disableUrlAccess'].forEach(key => {
            if (!shared.isSet(options, key) && hasOwn(defaults, key)) {
                this.data[key] = this.data[key] || defaults[key];
            }
        });
        // A transport created by the application, new SMTPTransport({...}), holds its own options,
        // createTransport has none to pass on for it. Its access flags only close as well
        const own = mailer.transporter?.options;
        ['disableFileAccess', 'disableUrlAccess'].forEach(key => {
            if (shared.isSet(own, key) && own[key]) {
                this.data[key] = own[key];
            }
        });
        ['normalizeHeaderKey', 'maxRecipients'].forEach(key => {
            if (!shared.isSet(options, key) && shared.isSet(own, key) && own[key] !== undefined) {
                this.data[key] = own[key];
            }
        });
    }
    resolveContent(data, key, options, callback) {
        // Most plugins call this with the legacy (data, key, callback) signature, which carries
        // no access policy. The policy belongs to the message, so apply it here. Explicit
        // options may only tighten it, never reopen what the transporter closed.
        if (!callback && typeof options === 'function') {
            callback = options;
            options = false;
        }
        options = options || {};
        const policy = {
            disableFileAccess: this.data.disableFileAccess || options.disableFileAccess,
            disableUrlAccess: this.data.disableUrlAccess || options.disableUrlAccess
        };
        return shared.resolveContent(data, key, policy, callback);
    }
    resolveAll(callback) {
        let keys;
        try {
            keys = this._prepareResolve();
        }
        catch (err) {
            // message data that can not be read as text, see MimeNode.stream()
            return callback(err);
        }
        let pos = 0;
        const resolveNext = () => {
            if (pos >= keys.length) {
                return callback(null, this.data);
            }
            const args = keys[pos++];
            if (!args[0] || !args[0][args[1]]) {
                return resolveNext();
            }
            shared.resolveContent(...args, { disableFileAccess: this.data.disableFileAccess, disableUrlAccess: this.data.disableUrlAccess }, (err, value) => {
                if (err) {
                    return callback(err);
                }
                const node = {
                    content: value
                };
                if (args[0][args[1]] && typeof args[0][args[1]] === 'object' && !Buffer.isBuffer(args[0][args[1]])) {
                    // The keys are the caller's, so copying them takes the same "__proto__"
                    // rule as the constructor. `key in node` stays as the already-set test
                    // here, unlike for the defaults: it also skips the Object.prototype
                    // member names, and letting message data land a `toString` string on a
                    // node only buys a TypeError the first time something stringifies it.
                    // What the content was loaded with is of no use any more and may hold credentials.
                    shared.copyOwnKeys(node, args[0][args[1]], key => key in node || ['content', 'path', 'href', 'raw', 'httpHeaders', 'tls'].includes(key));
                }
                args[0][args[1]] = node;
                resolveNext();
            });
        };
        setImmediate(() => resolveNext());
    }
    /**
     * Fills in the attachment defaults, parses the address fields and lists the content values
     * resolveAll has to resolve
     *
     * @internal
     */
    _prepareResolve() {
        const keys = [
            [this.data, 'html'],
            [this.data, 'text'],
            [this.data, 'watchHtml'],
            [this.data, 'amp'],
            [this.data, 'icalEvent']
        ];
        if (this.data.alternatives && this.data.alternatives.length) {
            this.data.alternatives.forEach((alternative, i) => {
                keys.push([this.data.alternatives, i]);
            });
        }
        if (this.data.attachments && this.data.attachments.length) {
            this.data.attachments.forEach((attachment, i) => {
                if (!attachment.filename) {
                    attachment.filename = shared.getSourceFilename(attachment.path || attachment.href) || 'attachment-' + (i + 1);
                    if (attachment.filename.indexOf('.') < 0) {
                        attachment.filename += '.' + mimeFuncs.detectExtension(attachment.contentType);
                    }
                }
                if (!attachment.contentType) {
                    attachment.contentType = mimeFuncs.detectMimeType(attachment.filename || attachment.path || attachment.href || 'bin');
                }
                keys.push([this.data.attachments, i]);
            });
        }
        const mimeNode = new MimeNode();
        const addressKeys = ['from', 'to', 'cc', 'bcc', 'sender', 'replyTo'];
        addressKeys.forEach(address => {
            let value;
            if (this.message) {
                value = [].concat(mimeNode._parseAddresses(this.message.getHeader(address === 'replyTo' ? 'reply-to' : address)) || []);
            }
            else if (this.data[address]) {
                value = [].concat(mimeNode._parseAddresses(this.data[address]) || []);
            }
            if (value && value.length) {
                this.data[address] = value;
            }
            else if (address in this.data) {
                this.data[address] = null;
            }
        });
        const singleKeys = ['from', 'sender'];
        singleKeys.forEach(address => {
            if (this.data[address]) {
                this.data[address] = this.data[address].shift();
            }
        });
        return keys;
    }
    /**
     * Destroys the content streams of the message once sending failed. A stream that was not
     * read to the end would otherwise keep the file or the socket behind it open
     */
    releaseStreams() {
        const data = this.data;
        const values = [data.html, data.text, data.watchHtml, data.amp, data.raw, data.icalEvent];
        for (const key of ['attachments', 'alternatives']) {
            if (Array.isArray(data[key])) {
                // one at a time, spreading a long enough list into the arguments throws
                for (const entry of data[key]) {
                    values.push(entry);
                }
            }
        }
        for (const value of values) {
            if (value && typeof value === 'object') {
                shared.destroyStream(value);
                shared.destroyStream(value.content);
                shared.destroyStream(value.raw);
            }
        }
    }
    normalize(callback) {
        const envelope = this.message.getEnvelope();
        const messageId = this.message.messageId();
        this.resolveAll((err, data) => {
            if (err) {
                return callback(err);
            }
            data.envelope = envelope;
            data.messageId = messageId;
            try {
                this._normalizeResolved(data);
            }
            catch (err) {
                // message data that can not be read as text, see MimeNode.stream()
                return callback(err);
            }
            return callback(null, data);
        });
    }
    /**
     * Turns the resolved message data into its JSON form: content as text or base64 and the
     * headers the message is going to carry
     *
     * @internal
     */
    _normalizeResolved(data) {
        ['html', 'text', 'watchHtml', 'amp'].forEach(key => {
            if (data[key] && data[key].content) {
                if (typeof data[key].content === 'string') {
                    data[key] = data[key].content;
                }
                else if (Buffer.isBuffer(data[key].content)) {
                    data[key] = data[key].content.toString();
                }
            }
        });
        if (data.icalEvent && Buffer.isBuffer(data.icalEvent.content)) {
            data.icalEvent.content = data.icalEvent.content.toString('base64');
            data.icalEvent.encoding = 'base64';
        }
        if (data.alternatives && data.alternatives.length) {
            data.alternatives.forEach((alternative) => {
                if (alternative && alternative.content && Buffer.isBuffer(alternative.content)) {
                    alternative.content = alternative.content.toString('base64');
                    alternative.encoding = 'base64';
                }
            });
        }
        if (data.attachments && data.attachments.length) {
            data.attachments.forEach((attachment) => {
                if (attachment && attachment.content && Buffer.isBuffer(attachment.content)) {
                    attachment.content = attachment.content.toString('base64');
                    attachment.encoding = 'base64';
                }
            });
        }
        data.normalizedHeaders = {};
        const headers = keyedHeaders(data.headers);
        Object.keys(headers).forEach(key => {
            if (shared.isProtoKey(key)) {
                return;
            }
            let value = [].concat(headers[key] || []).shift();
            value = (value && value.value) || value;
            if (value) {
                if (['references', 'in-reply-to', 'message-id', 'content-id'].includes(key)) {
                    value = this.message.encodeHeaderValue(key, value);
                }
                data.normalizedHeaders[key] = value;
            }
        });
        if (data.list && typeof data.list === 'object') {
            const listHeaders = this._getListHeaders(data.list);
            listHeaders.forEach(entry => {
                data.normalizedHeaders[entry.key] = entry.value.map(val => (val && val.value) || val).join(', ');
            });
        }
        if (data.references) {
            data.normalizedHeaders.references = this.message.encodeHeaderValue('references', data.references);
        }
        if (data.inReplyTo) {
            data.normalizedHeaders['in-reply-to'] = this.message.encodeHeaderValue('in-reply-to', data.inReplyTo);
        }
    }
    setMailerHeader() {
        if (!this.message || !this.data.xMailer) {
            return;
        }
        this.message.setHeader('X-Mailer', this.data.xMailer);
    }
    setPriorityHeaders() {
        if (!this.message || !this.data.priority) {
            return;
        }
        switch ((this.data.priority || '').toString().toLowerCase()) {
            case 'high':
                this.message.setHeader('X-Priority', '1 (Highest)');
                this.message.setHeader('X-MSMail-Priority', 'High');
                this.message.setHeader('Importance', 'High');
                break;
            case 'low':
                this.message.setHeader('X-Priority', '5 (Lowest)');
                this.message.setHeader('X-MSMail-Priority', 'Low');
                this.message.setHeader('Importance', 'Low');
                break;
            default:
            // do not add anything, since all messages are 'Normal' by default
        }
    }
    setListHeaders() {
        if (!this.message || !this.data.list || typeof this.data.list !== 'object') {
            return;
        }
        // add optional List-* headers. Each of these fields is allowed once, so a value from
        // the list option replaces a custom header of the same name
        this._getListHeaders(this.data.list).forEach(listHeader => {
            listHeader.value.forEach(value => {
                this.message.setHeader(listHeader.key, value);
            });
        });
    }
    /** @internal */
    _getListHeaders(listData) {
        return Object.keys(listData).map(listKey => {
            const { key, value } = buildListHeader(listKey, listData[listKey]);
            return { key, value: value ? [{ prepared: true, foldLines: true, value }] : [] };
        });
    }
}
