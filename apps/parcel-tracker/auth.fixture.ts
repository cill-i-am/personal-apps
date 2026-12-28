import assert from "node:assert/strict";

export const scripts = async (response: Response) => {
  const html = await response.text();
  return Array.from(html.matchAll(/<script[^>]*>(?<script>.*?)<\/script>/gsu), (match) => {
    const body = match.groups?.script;
    assert.ok(typeof body === "string");
    return body;
  });
};
interface Button {
  dataset: Record<string, string>;
  onclick?: () => Promise<void>;
}
type Submit = (event: {
  preventDefault: () => void;
  submitter: { value: string };
}) => Promise<void>;
export const signInForm = (path: string, submitter: string) => {
  const output = { textContent: "" };
  const result = { textContent: "" };
  const key: Button = { dataset: {} };
  const email = "test@example.invalid";
  const form: {
    0: { value: string };
    1: { value: string };
    nextElementSibling: typeof output;
    onsubmit?: Submit;
  } = { 0: { value: email }, 1: { value: "test" }, nextElementSibling: output };
  const elements = new Map<string, unknown>([
    ["form", form],
    ["key", key],
    ["result", result],
    ["p", {}],
    ["output", path === "/sign-in" ? result : output],
  ]);
  const lookup = (id: string) => elements.get(id);
  const location: { search: string; href?: string } = { search: "?client_id=reader" };
  const context = {
    document: { getElementById: lookup, querySelector: lookup },
    URLSearchParams,
    location,
    fetch: () => Response.error(),
  };
  const submit = async () => {
    assert.ok(form.onsubmit);
    const event = new Event("submit", { cancelable: true });
    await form.onsubmit({
      preventDefault: () => {
        event.preventDefault();
      },
      submitter: { value: submitter },
    });
    assert.equal(event.defaultPrevented, true);
  };
  const click = async () => {
    assert.ok(key.onclick);
    await key.onclick();
  };
  return { context, location, output, result, email, submit, click };
};
export const signOutForm = () => {
  const exit: Button = { dataset: {} };
  const status = { textContent: "" };
  const elements = new Map<string, unknown>([
    ["exit", exit],
    ["exit-status", status],
  ]);
  const location: { href?: string; replace: (url: string) => void } = {
    replace: (url) => {
      location.href = url;
    },
  };
  const context = {
    location,
    window: new EventTarget(),
    document: { getElementById: (id: string) => elements.get(id) },
  };
  const click = async () => {
    assert.ok(exit.onclick);
    await exit.onclick();
  };
  return { context, location, status, click };
};
