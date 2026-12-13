import { expect, test } from "bun:test";
import { jsonObjectOrEmpty, readJsonObjectBody } from "./json-object-body";

function jsonRequest(body: string | null) {
  return new Request("http://deckterm.test/api/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

test("jsonObjectOrEmpty keeps a plain object and turns every other value into {}", () => {
  const object = { path: "a", nested: { b: 1 } };
  expect(jsonObjectOrEmpty(object)).toBe(object);
  expect(jsonObjectOrEmpty({})).toEqual({});
  for (const value of [null, undefined, [], [1, 2], 5, 0, "x", "", true, false]) {
    expect(jsonObjectOrEmpty(value)).toEqual({});
  }
});

test("readJsonObjectBody returns a JSON object body unchanged", async () => {
  expect(
    await readJsonObjectBody(jsonRequest(JSON.stringify({ cwd: "/r", paths: ["a"] }))),
  ).toEqual({ cwd: "/r", paths: ["a"] });
});

test("readJsonObjectBody gives {} for null, an array, a number and a string", async () => {
  for (const value of [null, [], [{ cwd: "/r" }], 5, "x"]) {
    expect(await readJsonObjectBody(jsonRequest(JSON.stringify(value)))).toEqual({});
  }
});

test("readJsonObjectBody gives {} for broken JSON and an empty body", async () => {
  expect(await readJsonObjectBody(jsonRequest("{"))).toEqual({});
  expect(await readJsonObjectBody(jsonRequest(""))).toEqual({});
  expect(await readJsonObjectBody(jsonRequest(null))).toEqual({});
});
