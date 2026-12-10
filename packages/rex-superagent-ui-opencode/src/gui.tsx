import { Plugin } from "@opencode/plugin/gui";
import { setupMain } from "./gui/main.ts";
import { setupWindow } from "./gui/window.tsx";

export default Plugin.define({
  setup: setupWindow,
  main: setupMain,
});
