/**
 * Minimal ambient types for the two runtime-only modules that `src/main.ts` loads:
 * the Antigravity `sidecar_sdk` (provided by the host, never installed locally) and the
 * vendored board backend (copied into `sidecars/rex_board/` by `scripts/sync-vendor.mjs`).
 *
 * Keep these declarations structural and intentionally loose: they only need to describe
 * what `main.ts` touches, not the full board API.
 */

declare module 'sidecar_sdk' {
  export interface SidecarResponseOptions {
    contentType: string;
    status: number;
    headers: Record<string, string>;
  }

  export class Response {
    constructor(body: string | Buffer, options: SidecarResponseOptions);
  }

  export class SidecarApp {
    config?: { conversationId?: string };
    page(path: string, handler: () => Promise<Response>): void;
    api(path: string, handler: (data: Record<string, unknown>) => Promise<Response>, method: 'GET' | 'POST'): void;
    run(): Promise<{ address?(): unknown; close(callback?: (error?: Error) => void): unknown; closeIdleConnections?: () => void }>;
    close(): Promise<void>;
  }
}

/**
 * TypeScript resolves a relative `import('./backend.mjs')` against the filesystem first and never
 * matches an ambient module named `'./backend.mjs'`, so the pattern form is the only way to declare
 * the vendored sidecar backend that only exists after `scripts/sync-vendor.mjs` runs.
 */
declare module '*/backend.mjs' {
  export type RequestData = Record<string, unknown>;
  export type StaticAssetBody = string | Buffer;
  export type StaticAsset = StaticAssetBody | Uint8Array | { body: StaticAssetBody; contentType?: string };

  export interface BackendHandleResponse {
    status: number;
    contentType: string;
    body: StaticAssetBody;
    headers: Record<string, string>;
  }

  export interface BoardBackend {
    handle(method: string, pathname: string, data?: RequestData, headers?: import('node:http').IncomingHttpHeaders): Promise<BackendHandleResponse>;
    close?: () => void;
  }

  export interface BackendOptions {
    conversationId?: string;
    getConversationId?: () => string | null | undefined;
    getHostLocale?: (options?: { env?: NodeJS.ProcessEnv; homeDir?: string }) => Promise<string>;
    getHostTheme?: () => unknown;
    rexBin?: string | null;
    execute?: (file: string, args: string[], options: unknown) => Promise<unknown>;
    loadRegistry?: () => unknown;
    themePath?: string | null;
    settingsPath?: string | null;
    hostName?: string;
    cacheTtl?: number;
    staleWhileRevalidate?: boolean;
    rpc?: unknown;
    webDir?: string;
    vendorDir?: string;
    staticAssets?: Map<string, StaticAsset> | Record<string, StaticAsset>;
  }

  export interface StandaloneServerOptions extends BackendOptions {
    port?: number;
    backend?: BoardBackend;
  }

  export interface StandaloneServer {
    address(): import('node:net').AddressInfo | string | null;
    close(callback?: (error?: Error) => void): unknown;
    closeIdleConnections?: () => void;
  }

  export function resolveGhosttyDir(): string;
  export function resolveRexBin(): Promise<string | null>;
  export function resolveAntigravityHostLocale(options?: { env?: NodeJS.ProcessEnv; homeDir?: string }): Promise<string>;
  export function sanitizeTerminalHtml(rawHtml: unknown): string;
  export function createBackend(options?: BackendOptions): Promise<BoardBackend>;
  export function startStandaloneServer(options?: StandaloneServerOptions): Promise<StandaloneServer>;

  export const BOARD_VERSION: string;
  export const SUBAGENT_CTL: string;
  export const REGISTRY_PATH: string;
  export const STATIC_ASSETS: Record<string, StaticAsset>;
}

declare module '@bigmogician/rex-superagent-board/backend' {
  export type RequestData = Record<string, unknown>;
  export type StaticAssetBody = string | Buffer;
  export type StaticAsset = StaticAssetBody | Uint8Array | { body: StaticAssetBody; contentType?: string };

  export interface BackendHandleResponse {
    status: number;
    contentType: string;
    body: StaticAssetBody;
    headers: Record<string, string>;
  }

  export interface BoardBackend {
    handle(method: string, pathname: string, data?: RequestData, headers?: import('node:http').IncomingHttpHeaders): Promise<BackendHandleResponse>;
    close?: () => void;
  }

  export interface BackendOptions {
    conversationId?: string;
    getConversationId?: () => string | null | undefined;
    getHostLocale?: (options?: { env?: NodeJS.ProcessEnv; homeDir?: string }) => Promise<string>;
    getHostTheme?: () => unknown;
    rexBin?: string | null;
    execute?: (file: string, args: string[], options: unknown) => Promise<unknown>;
    loadRegistry?: () => unknown;
    themePath?: string | null;
    settingsPath?: string | null;
    hostName?: string;
    cacheTtl?: number;
    staleWhileRevalidate?: boolean;
    rpc?: unknown;
    webDir?: string;
    vendorDir?: string;
    staticAssets?: Map<string, StaticAsset> | Record<string, StaticAsset>;
  }

  export interface StandaloneServerOptions extends BackendOptions {
    port?: number;
    backend?: BoardBackend;
  }

  export interface StandaloneServer {
    address(): import('node:net').AddressInfo | string | null;
    close(callback?: (error?: Error) => void): unknown;
    closeIdleConnections?: () => void;
  }

  export function resolveGhosttyDir(): string;
  export function resolveRexBin(): Promise<string | null>;
  export function resolveAntigravityHostLocale(options?: { env?: NodeJS.ProcessEnv; homeDir?: string }): Promise<string>;
  export function sanitizeTerminalHtml(rawHtml: unknown): string;
  export function createBackend(options?: BackendOptions): Promise<BoardBackend>;
  export function startStandaloneServer(options?: StandaloneServerOptions): Promise<StandaloneServer>;

  export const BOARD_VERSION: string;
  export const SUBAGENT_CTL: string;
  export const REGISTRY_PATH: string;
  export const STATIC_ASSETS: Record<string, StaticAsset>;
}
