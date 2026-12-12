// Print the node's protocol parameters.
import { JamRpc } from '../src/rpc.js';
const rpc = new JamRpc(process.env.JAM_RPC ?? 'ws://localhost:19800');
console.log(JSON.stringify(await rpc.parameters(), null, 1));
rpc.close();
