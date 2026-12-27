import * as shared from '../shared/index.js';
import * as mimeFuncs from '../mime-funcs/index.js';
import crypto from 'node:crypto';
import * as errors from '../errors.js';
/**
 * Error for a hashAlgo value the crypto module does not know
 */
function unsupportedHashAlgoError(hashAlgo) {
    const err = new Error('Unsupported DKIM hash algorithm "' + hashAlgo + '"');
    err.code = errors.ECONFIG;
    return err;
}
/**
 * Returns DKIM signature header line
 *
 * @param headers Parsed headers object from MessageParser
 * @param hashAlgo Hash algorithm the body hash was calculated with, for example "sha256"
 * @param bodyHash Base64 encoded hash of the message
 * @param options DKIM options
 * @param options.domainName Domain name to be signed for
 * @param options.keySelector DKIM key selector to use
 * @param options.privateKey DKIM private key to use
 * @return Complete header line
 */
function sign(headers, hashAlgo, bodyHash, options) {
    options = options || {};
    // all listed fields from RFC4871 #5.5, plus List-Unsubscribe-Post: RFC 8058 only allows
    // one-click unsubscribe when the signature covers it next to List-Unsubscribe
    const defaultFieldNames = 'From:Sender:Reply-To:Subject:Date:Message-ID:To:' +
        'Cc:MIME-Version:Content-Type:Content-Transfer-Encoding:Content-ID:' +
        'Content-Description:Resent-Date:Resent-From:Resent-Sender:' +
        'Resent-To:Resent-Cc:Resent-Message-ID:In-Reply-To:References:' +
        'List-Id:List-Help:List-Unsubscribe:List-Unsubscribe-Post:List-Subscribe:List-Post:' +
        'List-Owner:List-Archive:OTP-Token';
    const fieldNames = options.headerFieldNames || defaultFieldNames;
    const canonicalizedHeaderData = relaxedHeaders(headers, fieldNames, options.skipFields);
    const dkimHeader = generateDKIMHeader(options.domainName, options.keySelector, canonicalizedHeaderData.fieldNames, hashAlgo, bodyHash);
    canonicalizedHeaderData.headers += 'dkim-signature:' + relaxedHeaderLine(dkimHeader);
    let signer;
    try {
        signer = crypto.createSign(('rsa-' + hashAlgo).toUpperCase());
    }
    catch (_E) {
        throw unsupportedHashAlgoError(hashAlgo);
    }
    // the header lines are 'binary' strings, so this reproduces the original header bytes
    signer.update(canonicalizedHeaderData.headers, 'latin1');
    let signature;
    try {
        signature = signer.sign(options.privateKey, 'base64');
    }
    catch (_E) {
        return false;
    }
    return dkimHeader + signature.replace(/(^.{73}|.{75}(?!\r?\n|\r))/g, '$&\r\n ').trim();
}
sign.relaxedHeaders = relaxedHeaders;
sign.unsupportedHashAlgoError = unsupportedHashAlgoError;
export default sign;
function generateDKIMHeader(domainName, keySelector, fieldNames, hashAlgo, bodyHash) {
    // the caller supplied tag values are interpolated straight into the tag list, and none of
    // them has any way to carry a control char, DEL, or one of the delimiters that would close
    // the value and open a tag of its own
    const cleanTagValue = (value) => (value || '').toString().replace(/[\x00-\x1f\x7f;=]/g, '');
    const dkim = [
        'v=1',
        'a=rsa-' + hashAlgo,
        'c=relaxed/relaxed',
        'd=' + shared.normalizeDomain(cleanTagValue(domainName), false),
        'q=dns/txt',
        's=' + cleanTagValue(keySelector),
        'bh=' + bodyHash
    ].join('; ');
    return mimeFuncs.foldLines('DKIM-Signature: ' + dkim, 76) + ';\r\n ' + foldFieldNames(cleanTagValue(fieldNames)) + ';\r\n b=';
}
/**
 * Builds the h= tag. The list has no whitespace to fold at, but RFC 6376 section 3.5 allows
 * folding whitespace around its colons
 */
function foldFieldNames(fieldNames) {
    const lines = [];
    let line = 'h=';
    // every name but the last one keeps the colon after it
    fieldNames.split(/(?<=:)/).forEach((entry, i) => {
        // the line starts with a space, and the last one ends with a semicolon
        if (i && line.length + entry.length > 74) {
            lines.push(line);
            line = '';
        }
        line += entry;
    });
    return lines.concat(line).join('\r\n ');
}
// A field name that can be listed in h= although the message has no such field: RFC 5322 ftext
// without the tag list delimiters
const OVERSIGN_FIELD_NAME = /^[\x21-\x39\x3c\x3e-\x7e]+$/;
function relaxedHeaders(headers, fieldNames, skipFields) {
    // how many times each field name is listed
    const includedFields = new Map();
    const skip = new Set();
    (skipFields || '')
        .toLowerCase()
        .split(':')
        .forEach(field => {
        skip.add(field.trim());
    });
    (fieldNames || '')
        .toLowerCase()
        .split(':')
        .map(field => field.trim())
        .filter(field => !skip.has(field))
        .forEach(field => {
        includedFields.set(field, (includedFields.get(field) || 0) + 1);
    });
    // a verifier takes the fields of a repeated name from bottom to top
    const bottomUp = headers.slice().reverse();
    const headersList = [];
    const fields = [];
    includedFields.forEach((listed, field) => {
        const present = bottomUp.filter(header => header.key === field);
        // a name listed once covers only the last field of that name
        const lines = listed > 1 ? present : present.slice(0, 1);
        lines.forEach(header => {
            fields.push(field);
            headersList.push(field + ':' + relaxedHeaderLine(header.line));
        });
        // over-signing (RFC 6376 sections 5.4.2 and 8.15), these add nothing to the hashed data
        if (listed > 1 && OVERSIGN_FIELD_NAME.test(field)) {
            for (let i = lines.length; i < listed; i++) {
                fields.push(field);
            }
        }
    });
    return {
        headers: headersList.join('\r\n') + '\r\n',
        fieldNames: fields.join(':')
    };
}
/**
 * Relaxed canonicalization of a header field value (RFC 6376 section 3.4.2): unfold, turn
 * every run of SP and HTAB into a single SP and drop the whitespace next to the colon and
 * at the end. Only SP and HTAB count as whitespace, so bytes that decode to other space
 * characters, such as a non-breaking space in a UTF-8 header, stay as they are
 */
function relaxedHeaderLine(line) {
    return line
        .substr(line.indexOf(':') + 1)
        .replace(/\r?\n/g, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/^ | $/g, '');
}
