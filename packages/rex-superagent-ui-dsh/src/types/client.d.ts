interface ReactElement {
  readonly type: unknown;
}

type ClientComponent<Props> = (props: Props) => ReactElement | null;
type Dispose = () => void;

interface ReactRuntime {
  createElement(tag: string, props: Record<string, unknown> | null, ...children: (ReactElement | string | null)[]): ReactElement;
  useState<State>(initial: State): [State, (next: State | ((previous: State) => State)) => void];
  useEffect(setup: () => Dispose | void, dependencies: readonly unknown[]): void;
  useMemo<Value>(compute: () => Value, dependencies: readonly unknown[]): Value;
  useRef<Value>(initial: Value): { current: Value };
}

export type Translate = (key: string, params?: Record<string, string | number>) => string;

interface SlotProps {
  sessionId?: string;
  t: Translate;
}

export interface PillProps extends SlotProps {
  openBoard(sessionId?: string): Promise<boolean>;
}

export interface BoardTabProps extends SlotProps {
  loadBoardUrl(sessionId?: string): Promise<string>;
}

export interface GuideIconProps {
  size?: number;
  className?: string;
}

interface EffectScope {
  effect(setup: () => Dispose, label: string): void;
}

interface BoardTab {
  id: string;
  kind: string;
  title(): string;
  guide: {
    id: string;
    order: number;
    title(): string;
    description(): string;
    icon: ClientComponent<GuideIconProps>;
  }[];
}

type SlotName = 'sidebar.right.pane.tab' | 'conversation.composer.dock';
type ShortcutKey = { code: string; modifiers: ('primary' | 'alt')[] };
type ShortcutResolution = { status: 'blocked'; reason: string } | { status: 'handled'; run(): void };

interface InjectedServices {
  commandUi: {
    register(contribution: {
      name: string;
      label(): string;
      description(): string;
      available(): boolean;
      ui: { kind: 'action'; run(session: { sessionId: string }): void };
    }): Dispose;
  };
  shortcuts: {
    register(contribution: {
      id: string;
      label(): string;
      aliases: string[];
      defaults: Record<`desktop:${'macos' | 'windows' | 'linux'}`, ShortcutKey>;
      regions: ('page' | 'editable' | 'terminal')[];
      modals: string[];
      resolve(): ShortcutResolution;
    }): Dispose;
  };
}

export interface ClientContext extends EffectScope {
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): Dispose;
    bind(namespace: string): Translate;
  };
  slots: {
    inject(name: SlotName, setup: () => Dispose): Dispose;
    register<Face extends object>(entry: {
      name: SlotName;
      key?: string;
      id?: string;
      order?: number;
      locale: string;
      inject(sessionId: string): Face;
    }, component: ClientComponent<SlotProps & Face>): Dispose;
  };
  sidebarRightTabs: {
    register(tab: BoardTab): Dispose;
    get?(kind: string): BoardTab | undefined;
  };
  sidebarRight: {
    openTab(kind: string): void;
    mounted?: { getSnapshot?(): string | null | undefined };
  };
  inject<Service extends keyof InjectedServices>(
    services: [Service],
    setup: (scope: EffectScope & Pick<InjectedServices, Service>) => void,
  ): void;
}

declare global {
  interface Window {
    __ModuleLoader__: {
      load(entry: {
        id: string;
        factory(loadModule: (id: 'react') => ReactRuntime): {
          inject: (keyof ClientContext)[];
          apply(ctx: ClientContext): void;
        };
      }): void;
    };
  }
}
