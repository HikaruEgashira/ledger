import { expect, test } from "bun:test";
import { join } from "node:path";

test("serve is not installed under launchd's Background throttling", async () => {
  const plist = await Bun.file(join(import.meta.dir, "../../launchd/reviewctl-serve.plist.in")).text();
  expect(/<key>ProcessType<\/key>\s*<string>(\w+)<\/string>/.exec(plist)?.[1]).toBe("Interactive");
});
