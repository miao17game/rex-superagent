declare module "electron" {
  export interface WebPreferences {
    nodeIntegration?: boolean;
    contextIsolation?: boolean;
    sandbox?: boolean;
    webSecurity?: boolean;
    webviewTag?: boolean;
    devTools?: boolean;
  }

  export class WebContents {
    isDestroyed(): boolean;
    isLoading?(): boolean;
    isLoadingMainFrame(): boolean;
    close(options?: { waitForBeforeUnload?: boolean }): void;
    loadURL(url: string): Promise<void>;
    executeJavaScript(code: string): Promise<unknown>;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" | "allow" }): void;
    on(event: "will-navigate" | "will-redirect", listener: (event: { preventDefault(): void }, url: string) => void): this;
    on(event: "did-finish-load", listener: () => void): this;
    on(event: "did-fail-load", listener: (event: unknown, errorCode: number, errorDescription: string) => void): this;
  }

  export class WebContentsView {
    constructor(options?: { webPreferences?: WebPreferences });
    readonly webContents: WebContents;
    setBackgroundColor?(color: string): void;
  }

  export class BrowserWindow {
    readonly id: number;
    readonly webContents: WebContents;
    isDestroyed(): boolean;
  }
}
