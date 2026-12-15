declare const __REX_BOARD_VERSION__: string;

declare module 'sidecar_sdk' {
  export class Response {
    constructor(body: string | Buffer, options: { contentType: string; status: number; headers: Record<string, string> });
  }

  export class SidecarApp {
    config?: { conversationId?: string };
    page(path: string, handler: () => Promise<Response>): void;
    api(path: string, handler: (data: Record<string, unknown>) => Promise<Response>, method: 'GET' | 'POST'): void;
    run(): Promise<{ closeIdleConnections?: () => void }>;
    close(): Promise<void>;
  }
}
