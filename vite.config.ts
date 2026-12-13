import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  build:
    mode === "standalone"
      ? {
          cssCodeSplit: false,
          rollupOptions: {
            output: {
              format: "iife",
            },
          },
        }
      : {
          rollupOptions: {
            output: {
              manualChunks(id) {
                if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/") || id.includes("node_modules/scheduler/")) {
                  return "react-vendor";
                }
              },
            },
          },
        },
}));
