declare module '*vendor/backend.mjs' {
  import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';

  export interface BoardResponse {
    status: number;
    contentType?: string;
    body?: string | Buffer | null;
    headers?: OutgoingHttpHeaders;
  }

  export interface Backend {
    handle(method: string, pathname: string, data?: Record<string, unknown>, headers?: IncomingHttpHeaders): Promise<BoardResponse>;
    close?(): void;
  }

  export function createBackend(options: {
    webDir: string;
    vendorDir: string;
    getConversationId(): string;
    getHostLocale(): string;
    getHostTheme(): import('../host-integration.js').HostTheme | null;
    hostName?: string;
    settingsPath?: string | null;
  }): Promise<Backend>;
}
