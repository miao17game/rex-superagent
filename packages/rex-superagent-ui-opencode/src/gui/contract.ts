import { Ipc } from "@opencode/plugin/gui";
import { Schema } from "effect";

export const BoardAgentSchema = Schema.Struct({
  blockId: Schema.String,
  sessionId: Schema.String,
  sessionLabel: Schema.String,
  windowId: Schema.String,
  windowLabel: Schema.String,
  label: Schema.String,
  topic: Schema.String,
  agentType: Schema.String,
  status: Schema.String,
  managed: Schema.Boolean,
  cwd: Schema.String,
  title: Schema.String,
  taskSummary: Schema.String,
  conversationId: Schema.String,
  alive: Schema.Boolean,
  doneDetected: Schema.Boolean,
  snapshotAvailable: Schema.optional(Schema.Boolean),
});

export type BoardAgent = typeof BoardAgentSchema.Type;

export const BoardSnapshotSchema = Schema.Struct({
  ok: Schema.Boolean,
  rexAvailable: Schema.Boolean,
  etag: Schema.String,
  conversationId: Schema.String,
  counts: Schema.Struct({
    conv: Schema.Number,
    managed: Schema.Number,
    all: Schema.Number,
  }),
  agents: Schema.Array(BoardAgentSchema),
});

export type BoardSnapshot = typeof BoardSnapshotSchema.Type;

export const RexBoardIpc = Ipc.define({
  id: "rex-superagent-ui",
  methods: {
    ensureEmbed: {
      input: Schema.Struct({
        route: Schema.optional(Schema.String),
        locale: Schema.optional(Schema.String),
      }),
      output: Schema.Struct({
        embedId: Schema.String,
        url: Schema.String,
        port: Schema.Number,
        pageReady: Schema.Boolean,
      }),
    },
    setVisible: {
      input: Schema.Struct({
        visible: Schema.Boolean,
      }),
      output: Schema.Struct({
        ok: Schema.Boolean,
      }),
    },
    syncContext: {
      input: Schema.Struct({
        conversationId: Schema.String,
        scheme: Schema.Literals(["light", "dark"]),
        cssVariables: Schema.Record(Schema.String, Schema.String),
        locale: Schema.optional(Schema.String),
        blockId: Schema.optional(Schema.String),
        scope: Schema.optional(Schema.Literals(["conv", "managed", "all"])),
      }),
      output: Schema.Struct({
        ok: Schema.Boolean,
      }),
    },
    getBoard: {
      input: Schema.Struct({
        scope: Schema.optional(Schema.Literals(["conv", "managed", "all"])),
        conversationId: Schema.optional(Schema.String),
      }),
      output: BoardSnapshotSchema,
    },
    action: {
      input: Schema.Struct({
        action: Schema.Literals(["approve", "interrupt", "close", "send", "restore"]),
        blockId: Schema.String,
        sessionId: Schema.optional(Schema.String),
        task: Schema.optional(Schema.String),
      }),
      output: Schema.Struct({
        ok: Schema.Boolean,
        error: Schema.optional(Schema.String),
      }),
    },
  },
  events: {
    boardUpdated: BoardSnapshotSchema,
    embedReady: Schema.Struct({
      embedId: Schema.String,
      url: Schema.String,
    }),
  },
});
