// Loaded before Next, including its build workers. Reject non-loopback TCP
// destinations before Node can perform an external DNS lookup.
const { Socket } = require('node:net');
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
    const [options, host] = Array.isArray(args[0]) ? args[0] : args;
    const destination = typeof options === 'object' ? options.host : host;
    if (destination !== '127.0.0.1' && destination !== '::1') {
        throw new Error('External requests disabled in local testnet');
    }
    return connect.apply(this, args);
};
