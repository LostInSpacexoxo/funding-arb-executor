import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { isIP } from 'node:net';

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const target = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!target || !isIP(target.host ?? '') || !['127.0.0.1', '::1'].includes(target.host))
    throw Error('External connection blocked in offline suite');
  return connect.apply(this, args);
};
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== '127.0.0.1') throw Error('External fetch blocked in offline suite');
  return nativeFetch(input, init);
};
syncBuiltinESMExports();
