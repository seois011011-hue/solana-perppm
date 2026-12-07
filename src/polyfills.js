import { Buffer } from "buffer";

if (!globalThis.Buffer) globalThis.Buffer = Buffer;
if (typeof window !== "undefined" && !window.Buffer) window.Buffer = Buffer;
if (!globalThis.global) globalThis.global = globalThis;
