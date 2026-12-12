// Structural copy of the KVAdapter contract from PlugPort's
// packages/shared/src/index.ts, so this package builds without the prod repo.
// Keep in step with it.

export interface KVEntry {
    key: string;
    value: Buffer | Uint8Array;
}

export interface ScanOptions {
    prefix?: string;
    startKey?: string;
    endKey?: string;
    limit?: number;
    reverse?: boolean;
}

export interface KVAdapter {
    get(key: string): Promise<Buffer | null>;
    put(key: string, value: Buffer | Uint8Array): Promise<void>;
    delete(key: string): Promise<boolean>;
    scan(options: ScanOptions): Promise<KVEntry[]>;
    has(key: string): Promise<boolean>;
    count(prefix?: string): Promise<number>;
    clear(): Promise<void>;
    batchWrite?(puts: { key: string; value: Buffer | Uint8Array }[], deletes: string[]): Promise<void>;
}

export interface DiagnosticAdapter {
    getKeyCount(): number;
    getEstimatedSizeBytes(): number;
    close?(): Promise<void>;
}
