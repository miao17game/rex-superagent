declare module "@bigmogician/rex-superagent-board/backend" {
  export interface BackendHandleResponse {
    status: number;
    contentType: string;
    body: string | Buffer;
    headers: Record<string, string>;
  }

  export interface BoardBackend {
    handle(
      method: string,
      pathname: string,
      data?: Record<string, unknown>,
      headers?: Record<string, string>,
    ): Promise<BackendHandleResponse>;
    close?: () => void;
  }

  export function createBackend(options?: {
    conversationId?: string;
    getConversationId?: () => string;
    rexBin?: string | null;
    webDir?: string;
    vendorDir?: string;
    staticAssets?: Map<string, { body: string | Buffer; contentType?: string }> | Record<string, { body: string | Buffer; contentType?: string }>;
  }): Promise<BoardBackend>;

  export function startStandaloneServer(options?: {
    port?: number;
    backend?: BoardBackend;
  }): Promise<import("node:http").Server>;
}
