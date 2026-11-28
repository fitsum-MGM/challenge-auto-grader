// @types/node in this workspace is ^20.0.0, while runtime is Node 26 where
// node:crypto exports stable argon2/argon2Sync. Augment node:crypto locally
// so strict TypeScript checks without upgrading @types/node.
declare module 'node:crypto' {
  export type Argon2Algorithm = 'argon2d' | 'argon2i' | 'argon2id';

  export interface Argon2Parameters {
    message: string | NodeJS.ArrayBufferView;
    nonce: string | NodeJS.ArrayBufferView;
    parallelism: number;
    tagLength: number;
    memory: number;
    passes: number;
    secret?: string | NodeJS.ArrayBufferView;
    associatedData?: string | NodeJS.ArrayBufferView;
  }

  export function argon2(
    algorithm: Argon2Algorithm,
    parameters: Argon2Parameters,
    callback: (err: Error | null, derivedKey: Buffer) => void,
  ): void;
}
