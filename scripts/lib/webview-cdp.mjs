// Drive the real desktop UI through WebView2's DevTools protocol. The app is
// unchanged: `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` opens the port for the
// launched process only. Clicks and typing are real input events.

const POLL_MS = 150;

export async function connectWebview(port, { timeoutMs = 90_000, match = isMainPage, onConsole } = {}) {
  const deadline = Date.now() + timeoutMs;
  let target;
  while (!target && Date.now() < deadline) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = pages.find((page) => page.type === "page" && match(page));
    } catch {
      // The webview has not opened its port yet.
    }
    if (!target) await sleep(POLL_MS);
  }
  if (!target) throw new Error(`No webview page appeared on DevTools port ${port}`);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", () => fail(new Error("DevTools socket failed")), { once: true });
  });
  return new Webview(socket, onConsole);
}

function isMainPage(page) {
  return !/avatar\.html/.test(page.url) && /tauri\.localhost|tauri:\/\//.test(page.url);
}

class Webview {
  constructor(socket, onConsole) {
    this.socket = socket;
    this.pending = new Map();
    this.sequence = 0;
    this.errors = [];
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.method === "Runtime.exceptionThrown") {
        this.errors.push(message.params.exceptionDetails?.exception?.description ?? "exception");
      }
      if (message.method === "Runtime.consoleAPICalled") {
        const text = message.params.args
          .map((arg) => arg.value ?? arg.description ?? arg.type)
          .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
          .join(" ");
        onConsole?.(`${message.params.type}: ${text}`);
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.fail(new Error(message.error.message));
      else waiter.done(message.result);
    });
    socket.addEventListener("close", () => {
      for (const waiter of this.pending.values()) waiter.fail(new Error("webview closed"));
      this.pending.clear();
    });
    void this.send("Runtime.enable").catch(() => undefined);
  }

  send(method, params = {}) {
    const id = ++this.sequence;
    return new Promise((done, fail) => {
      if (this.socket.readyState !== 1) return fail(new Error("webview closed"));
      this.pending.set(id, { done, fail });
      this.socket.send(JSON.stringify({ id, method, params }));
      return undefined;
    });
  }

  /** Run a function in the page with JSON arguments. */
  async evaluate(fn, ...args) {
    const result = await this.send("Runtime.evaluate", {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      returnByValue: true,
      awaitPromise: true,
      // The page keeps its own content security policy, also for code called from here.
      allowUnsafeEvalBlockedByCSP: false,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.exception?.value ?? result.exceptionDetails.text);
    }
    return result.result.value;
  }

  async waitFor(description, fn, args = [], timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(fn, ...args);
        if (value) return value;
      } catch (error) {
        last = error;
      }
      await sleep(POLL_MS);
    }
    const screen = await this.text().catch(() => "(unavailable)");
    throw new Error(
      `Timed out waiting for ${description}${last ? `: ${last.message}` : ""}\n--- visible text ---\n${screen.slice(-3000)}`,
    );
  }

  text(selector = "body") {
    return this.evaluate((css) => document.querySelector(css)?.innerText ?? "", selector);
  }

  /** Activate a visible control by keyboard, even when the transcript is shifting. */
  async pressControl(pattern, { selector = "button", timeoutMs = 30_000 } = {}) {
    await this.waitFor(`a control named ${pattern}`, (source, css) => {
      const wanted = new RegExp(source, "i");
      const element = [...document.querySelectorAll(css)].find((element) => {
        const name = (element.getAttribute("aria-label") || element.innerText || element.title || "").trim();
        const box = element.getBoundingClientRect();
        return wanted.test(name) && box.width > 0 && box.height > 0 && !element.disabled;
      });
      if (!element) return false;
      element.focus();
      return document.activeElement === element;
    }, [pattern.source, selector], timeoutMs);
    await this.pressEnter();
  }

  /** Focus a field, replace its value and optionally press Enter. */
  async type(selector, value, { submit = false, timeoutMs = 30_000 } = {}) {
    await this.waitFor(`field ${selector}`, (css) => {
      const field = [...document.querySelectorAll(css)].find((element) => element.getBoundingClientRect().width > 0 && !element.disabled);
      if (!field) return false;
      field.focus();
      field.select?.();
      return true;
    }, [selector], timeoutMs);
    await this.send("Input.insertText", { text: value });
    if (submit) await this.pressEnter();
  }

  async pressEnter() {
    for (const type of ["keyDown", "keyUp"]) {
      await this.send("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
        ...(type === "keyDown" ? { text: "\r" } : {}),
      });
    }
  }

  async screenshot() {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    return Buffer.from(data, "base64");
  }

  close() {
    this.socket.close();
  }
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}
