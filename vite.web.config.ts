import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: "@esTypes", replacement: path.resolve(__dirname, "src") },
    ],
  },
  root: path.resolve(__dirname, "src/js/main"),
  base: "./",
  build: {
    outDir: path.resolve(__dirname, "dist-web"),
    emptyOutDir: true,
    sourcemap: false,
  },
});
