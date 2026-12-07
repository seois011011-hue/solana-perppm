import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  define: {
    global: "globalThis",
    "process.env": "{}"
  },
  resolve: {
    dedupe: ["@solana/web3.js", "@anchor-lang/core", "@solana/spl-token"]
  },
  optimizeDeps: {
    include: ["buffer", "bs58", "@solana/web3.js", "@solana/spl-token", "@anchor-lang/core", "@pm-amm/sdk"]
  },
  build: {
    outDir: "docs",
    emptyOutDir: false,
    target: "esnext"
  }
});
