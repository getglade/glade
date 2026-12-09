import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { withProgram } from "../src/sessions.ts";

const SHELL = "com.superlogical.terminal.shell";
const PROGRAM = ["node", "/opt/glade-welcome/main.ts"];

function terminal(options?: Record<string, unknown>) {
  return { layout: { block: { flavor: SHELL, ...(options ? { options } : {}) } } };
}

describe("a new session's windows", () => {
  test("run the image's program, with no shell around it, where the client asked for a shell", () => {
    const asked = [terminal({ cwd: "/work" })];

    assert.deepEqual(withProgram(asked, PROGRAM), [
      terminal({ cwd: "/work", shell: "none", command: PROGRAM }),
    ]);
  });

  test("keep a command the client gave, as docker run keeps the command it's given", () => {
    const asked = [terminal({ command: ["htop"] })];

    assert.deepEqual(withProgram(asked, PROGRAM), asked);
  });

  test("reach terminals inside splits, and leave other blocks alone", () => {
    const editor = { flavor: "com.example.editor", options: { path: "/x" } };
    const asked = [{ layout: { split: { children: [{ block: { flavor: SHELL } }, { block: editor }] } } }];

    const got = withProgram(asked, PROGRAM);

    const children = [
      { block: { flavor: SHELL, options: { shell: "none", command: PROGRAM } } },
      { block: editor },
    ];
    assert.deepEqual(got, [{ layout: { split: { children } } }]);
  });
});
