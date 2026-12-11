// Contract discovery must remain offline. No real credentials are sent.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const blocked = () => { throw new Error('NETWORK_DISABLED_FOR_CONTRACT_TEST'); };
globalThis.fetch = blocked;
http.request = http.get = https.request = https.get = blocked;
net.connect = net.createConnection = blocked;
childProcess.exec = childProcess.execFile = childProcess.spawn = blocked;
syncBuiltinESMExports();
