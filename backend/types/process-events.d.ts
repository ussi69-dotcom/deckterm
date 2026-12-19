// bun-types declares the overloads of Bun's own "memoryPressure" event directly
// on NodeJS.Process. @types/node declares every other process event
// ("SIGTERM", "uncaughtException", ...) only through the generic signatures
// Process inherits from its event map, and a method declared on the interface
// itself hides the inherited ones, so process.on("SIGTERM", ...) would no
// longer type-check. bun-types re-declares the generic off/removeListener for
// the same reason; this file does it for the other listener methods, typed by
// the same event map.
import type { ProcessEventMap } from "node:process";

export {};

declare global {
  namespace NodeJS {
    interface Process {
      on<E extends keyof ProcessEventMap>(
        eventName: E,
        listener: (...args: ProcessEventMap[E]) => void,
      ): this;
      on(eventName: string | symbol, listener: (...args: any[]) => void): this;
      once<E extends keyof ProcessEventMap>(
        eventName: E,
        listener: (...args: ProcessEventMap[E]) => void,
      ): this;
      once(eventName: string | symbol, listener: (...args: any[]) => void): this;
      addListener<E extends keyof ProcessEventMap>(
        eventName: E,
        listener: (...args: ProcessEventMap[E]) => void,
      ): this;
      addListener(
        eventName: string | symbol,
        listener: (...args: any[]) => void,
      ): this;
      prependListener<E extends keyof ProcessEventMap>(
        eventName: E,
        listener: (...args: ProcessEventMap[E]) => void,
      ): this;
      prependListener(
        eventName: string | symbol,
        listener: (...args: any[]) => void,
      ): this;
      prependOnceListener<E extends keyof ProcessEventMap>(
        eventName: E,
        listener: (...args: ProcessEventMap[E]) => void,
      ): this;
      prependOnceListener(
        eventName: string | symbol,
        listener: (...args: any[]) => void,
      ): this;
      emit<E extends keyof ProcessEventMap>(
        eventName: E,
        ...args: ProcessEventMap[E]
      ): boolean;
      emit(eventName: string | symbol, ...args: any[]): boolean;
    }
  }
}
