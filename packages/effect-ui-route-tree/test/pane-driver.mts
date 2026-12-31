import assert from "node:assert/strict";
import { createServer } from "node:http";
import { build } from "esbuild";
import type { Browser } from "playwright";
import { withFixture } from "./browser-harness.mts";

const prepareBundle = async () => {
  const bundle = await build({
    entryPoints: ["test/pane-native.mjs"],
    bundle: true,
    format: "esm",
    write: false,
  });
  const [output] = bundle.outputFiles;
  assert.ok(output);
  const code = output.text;
  const lines = code.split("\n");
  const start = lines.findLastIndex((line) => line.includes("function* bindPane("));
  assert.ok(start > 0);
  const callback = /new ResizeObserver\((?<name>\w+)\)/u.exec(lines.slice(start).join("\n"))?.groups
    ?.name;
  assert.ok(callback !== undefined);
  return { code, lines, start, callback };
};

const bundleInfo = await prepareBundle();

export const run = async (browser: Browser, next: string) => {
  const { code, lines, start, callback } = bundleInfo;
  const server = createServer((req, res) => {
    if (req.url === "/pane.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(code);
    } else {
      res.end("<body></body>");
    }
  });
  return await withFixture(server, browser, {}, async (page, origin) => {
    const url = `${origin}/pane.js`;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Debugger.enable");
    const watch = async (text: string, expression: string) => {
      const lineNumber = lines.findIndex((line, i) => i >= start && line.trim().startsWith(text));
      assert.ok(lineNumber !== -1, text);
      await cdp.send("Debugger.setBreakpointByUrl", {
        url,
        lineNumber,
        condition: `(${expression},false)`,
      });
    };
    await watch(
      "observer.observe(content)",
      `document.pane.targets.push(content),document.pane.deliver=${callback}`,
    );
    await watch("observer.observe(element)", "document.pane.targets.push(element)");
    await watch("observer?.disconnect()", "observer && document.pane.disconnects++");
    await watch("element.scrollTo(", "document.pane.scrolls.push([x,y])");
    await watch("} catch (error)", "document.pane.error=error");
    await page.exposeFunction("paneListeners", async () => {
      const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
        expression:
          "Object.entries(getEventListeners(document.pane.element)).flatMap(([type, entries]) => entries.map(()=>type))",
        includeCommandLineAPI: true,
        returnByValue: true,
      });
      assert.equal(exceptionDetails, undefined);
      const names: unknown = result.value;
      assert.ok(Array.isArray(names));
      assert.ok(names.every((name: unknown): name is string => typeof name === "string"));
      return names;
    });
    await page.goto(origin);
    const result: unknown = await page.evaluate(
      `import("${url}").then(module=>module.exercise(${JSON.stringify(next)}))`,
    );
    assert.ok(typeof result === "object" && result !== null);
    return new Map<string, unknown>(Object.entries(result));
  });
};
