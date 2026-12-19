export type BoardScope = 'conv' | 'managed' | 'all';

export interface BoardCounts {
  conv: number;
  managed: number;
  all: number;
  activeConv: number;
  activeManaged: number;
}

export interface ThemePayload {
  scheme?: 'light' | 'dark';
  foreground?: string;
  background?: string;
  cursor?: string;
  palette?: string[];
}

export interface UiSettings {
  fontSizeDelta: number;
  lineHeightDelta: number;
  showExited: boolean;
}

export interface HostThemePayload {
  scheme?: string;
  themeType?: string;
  cssVariables?: Record<string, string>;
}

export interface Agent {
  blockId: string;
  sessionId: string;
  sessionLabel: string;
  windowId: string;
  windowLabel: string;
  label: string;
  placement: string;
  owner: string;
  topic: string;
  agentType: string;
  status: string;
  managed: boolean;
  cwd: string;
  title: string;
  taskSummary: string;
  doneFile: string;
  doneDetected: boolean;
  snapshotAvailable: boolean;
  snapshotAt?: number | string;
  resumeMode?: string;
  restoredFrom?: string;
  restoredTo?: string;
  conversationId: string;
  createdAt: number | string;
  updatedAt: number | string;
  alive: boolean;
  tailPreview: string[];
}

export type BoardPayload = { unchanged: true; etag: string } | {
  unchanged: false;
  etag: string;
  conversationId: string;
  scope: BoardScope;
  hostName?: string;
  hostLocale?: string;
  hostTheme?: HostThemePayload;
  homeDir?: string;
  counts: BoardCounts;
  updatedAt: number;
  agents: Agent[];
};

export interface CapturePayload {
  blockId: string;
  sessionId: string;
  vt?: string;
  text?: string;
  html?: string;
  cols: number;
  rows: number;
  owner: string;
  snapshot?: boolean;
  lineCount: number;
  truncated: boolean;
  capturedAt: number;
}
