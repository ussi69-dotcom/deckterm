import { expect, test } from "bun:test";
import {
  ACCESS_SUBJECT_MAX_LENGTH,
  checkAccessSubject,
} from "./access-subject";

test("the longest ID is 128 characters", () => {
  expect(ACCESS_SUBJECT_MAX_LENGTH).toBe(128);
});

test("an empty ID, or one of only white space, is required", () => {
  expect(checkAccessSubject("")).toBe("required");
  expect(checkAccessSubject("   ")).toBe("required");
  expect(checkAccessSubject("\t\n")).toBe("required");
  expect(checkAccessSubject(undefined)).toBe("required");
  expect(checkAccessSubject(42)).toBe("required");
});

test("one to 128 printable ASCII characters are accepted", () => {
  expect(checkAccessSubject("a")).toBe("ok");
  expect(checkAccessSubject("!")).toBe("ok");
  expect(checkAccessSubject("~")).toBe("ok");
  expect(checkAccessSubject("x".repeat(128))).toBe("ok");
  // Trimmed first, like the route does.
  expect(checkAccessSubject("  " + "x".repeat(128) + "\n")).toBe("ok");
});

test("129 characters are refused", () => {
  expect(checkAccessSubject("x".repeat(129))).toBe("invalid");
});

test("a space, a tab, a line break or a control character inside is refused", () => {
  expect(checkAccessSubject("ab cd")).toBe("invalid");
  expect(checkAccessSubject("ab\tcd")).toBe("invalid");
  expect(checkAccessSubject("ab\ncd")).toBe("invalid");
  expect(checkAccessSubject("ab\rcd")).toBe("invalid");
  expect(checkAccessSubject("ab\u0000cd")).toBe("invalid");
  expect(checkAccessSubject("ab\u001bcd")).toBe("invalid");
  expect(checkAccessSubject("ab\u007fcd")).toBe("invalid");
});

test("a non-ASCII character is refused", () => {
  expect(checkAccessSubject("caf\u00e9")).toBe("invalid");
  expect(checkAccessSubject("ab\u00a0cd")).toBe("invalid");
  expect(checkAccessSubject("\u0161")).toBe("invalid");
});

test("a UUID is accepted", () => {
  expect(checkAccessSubject("1f6b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d")).toBe("ok");
});

test("a value with @ is accepted by the server rule", () => {
  // The page refuses it as a pasted e-mail; the server does not guess.
  expect(checkAccessSubject("person@example.com")).toBe("ok");
});
