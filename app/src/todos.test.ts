import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDir, readTodos, todoEnv } from "./todos.ts";

describe("configDir", () => {
  it("prefers CLAUDE_CONFIG_DIR in worker_command", () => expect(configDir(["/usr/bin/env", "CLAUDE_CONFIG_DIR=/x"], { CLAUDE_CONFIG_DIR: "/y" })).toBe("/x"));
  it("falls back to env", () => expect(configDir([], { CLAUDE_CONFIG_DIR: "/y" })).toBe("/y"));
});

describe("readTodos", () => {
  it("reads and orders the session's task files, skipping broken ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "todos-"));
    const d = join(dir, "tasks", "s-1");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "10.json"), JSON.stringify({ id: "10", subject: "b", status: "completed" }));
    writeFileSync(join(d, "2.json"), JSON.stringify({ id: "2", subject: "a", status: "in_progress", activeForm: "doing a" }));
    writeFileSync(join(d, "3.json"), "{");
    expect(readTodos(dir, "s-1").map((t) => [t.subject, t.status])).toEqual([["a", "in_progress"], ["b", "completed"]]);
  });
  it("is empty for an unknown session", () => expect(readTodos(tmpdir(), "nope")).toEqual([]));
});

it("todoEnv pins the list to the session", () => expect(todoEnv("s").CLAUDE_CODE_TASK_LIST_ID).toBe("s"));
