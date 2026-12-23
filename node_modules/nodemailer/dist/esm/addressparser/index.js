import { parseAddressList } from './parser.js';
function addressparser(str, options) {
    const parsedAddresses = parseAddressList((str || '').toString());
    if (options?.flatten) {
        // groups do not nest, so the members of a group are mailboxes
        return parsedAddresses.flatMap(entry => (entry.group ? entry.group : [entry]));
    }
    return parsedAddresses;
}
export default addressparser;
