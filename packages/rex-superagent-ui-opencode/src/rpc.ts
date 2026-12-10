import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

export const AgentItem = Schema.Struct({
  blockId: Schema.String,
  sessionId: Schema.String,
  agentType: Schema.String,
  status: Schema.String,
  label: Schema.String,
  topic: Schema.String,
  taskSummary: Schema.String,
  cwd: Schema.String,
  title: Schema.String,
  alive: Schema.Boolean,
  managed: Schema.Boolean,
  conversationId: Schema.String,
});

export const BoardSummaryInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    scope: Schema.optional(Schema.Literals(["conv", "managed", "all"])),
    conversationId: Schema.optional(Schema.String),
  }),
);

export const BoardSummaryOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    ok: Schema.Boolean,
    conversationId: Schema.String,
    counts: Schema.Struct({
      conv: Schema.Number,
      managed: Schema.Number,
      all: Schema.Number,
    }),
    agents: Schema.Array(AgentItem),
  }),
);

export const DesktopSyncInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    clientId: Schema.String,
    sessionIds: Schema.Array(Schema.String),
    ttlMs: Schema.optional(Schema.Number),
  }),
);

export const DesktopSyncOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    ok: Schema.Boolean,
    activeCount: Schema.Number,
  }),
);

export const RexSubagentsRpc = Rpc.define({
  id: "rex-superagent-ui",
  methods: {
    boardSummary: {
      input: BoardSummaryInput,
      output: BoardSummaryOutput,
    },
    syncDesktopSessions: {
      input: DesktopSyncInput,
      output: DesktopSyncOutput,
    },
  },
  events: {},
});

