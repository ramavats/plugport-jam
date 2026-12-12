// Minimal JAM node RPC client (JIP-2: JSON-RPC 2.0 over WebSocket,
// positional params, binary as padded base64). Uses Node's built-in WebSocket.

import type { Bytes } from './bytes.js';

export const b64 = (b: Bytes): string => Buffer.from(b).toString('base64');
export const unb64 = (s: string): Bytes => new Uint8Array(Buffer.from(s, 'base64'));

export interface BlockDescriptor {
    header_hash: string;
    slot: number;
}

export interface ProtocolParameters {
    max_refine_gas: number;
    max_accumulate_gas: number;
    max_input?: number;
    max_work_items?: number;
    max_extrinsics?: number;
    max_exports?: number;
    [k: string]: unknown;
}

export class RpcError extends Error {
    constructor(
        readonly method: string,
        readonly detail: unknown,
    ) {
        super(`JAM RPC ${method}: ${JSON.stringify(detail)}`);
    }
}

export class JamRpc {
    private ws: WebSocket | null = null;
    private opening: Promise<WebSocket> | null = null;
    private nextId = 1;
    private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

    constructor(
        readonly url = 'ws://localhost:19800',
        private readonly timeoutMs = 30_000,
    ) {}

    private connect(): Promise<WebSocket> {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
        if (this.opening) return this.opening;
        this.opening = new Promise<WebSocket>((resolve, reject) => {
            const ws = new WebSocket(this.url);
            ws.onopen = () => {
                this.ws = ws;
                this.opening = null;
                resolve(ws);
            };
            ws.onerror = () => {
                this.opening = null;
                reject(new Error(`cannot connect to JAM node at ${this.url}`));
            };
            ws.onclose = () => {
                this.ws = null;
                for (const [, p] of this.pending) p.reject(new Error('JAM RPC connection closed'));
                this.pending.clear();
            };
            ws.onmessage = (ev) => this.onMessage(String(ev.data));
        });
        return this.opening;
    }

    private onMessage(text: string): void {
        let msg: { id?: number; result?: unknown; error?: unknown };
        try {
            msg = JSON.parse(text);
        } catch {
            return;
        }
        if (typeof msg.id !== 'number') return; // subscription notifications: unused for now
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error !== undefined) p.reject(new RpcError('call', msg.error));
        else p.resolve(msg.result);
    }

    async call<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
        const ws = await this.connect();
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new RpcError(method, 'timeout'));
            }, this.timeoutMs);
            this.pending.set(id, {
                resolve: (v) => resolve(v as T),
                reject: (e) => reject(e instanceof RpcError ? new RpcError(method, e.detail) : e),
                timer,
            });
            ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        });
    }

    close(): void {
        this.ws?.close();
        this.ws = null;
    }

    // ---- Typed wrappers for the methods we use ----

    async parameters(): Promise<ProtocolParameters> {
        const r = await this.call<Record<string, ProtocolParameters>>('parameters');
        return Object.values(r)[0]!; // {"V1": {...}}
    }
    bestBlock = () => this.call<BlockDescriptor>('bestBlock');
    finalizedBlock = () => this.call<BlockDescriptor>('finalizedBlock');
    parent = (headerHash: string) => this.call<BlockDescriptor>('parent', headerHash);
    stateRoot = async (headerHash: string) => unb64(await this.call<string>('stateRoot', headerHash));
    beefyRoot = async (headerHash: string) => unb64(await this.call<string>('beefyRoot', headerHash));
    async serviceData(headerHash: string, service: number): Promise<Bytes | null> {
        const r = await this.call<string | null>('serviceData', headerHash, service);
        return r === null ? null : unb64(r);
    }
    async serviceValue(headerHash: string, service: number, key: Bytes): Promise<Bytes | null> {
        const r = await this.call<string | null>('serviceValue', headerHash, service, b64(key));
        return r === null ? null : unb64(r);
    }
    submitWorkPackage = (core: number, pkg: Bytes, extrinsics: Bytes[] = []) =>
        this.call<null>('submitWorkPackage', core, b64(pkg), extrinsics.map(b64));
}
