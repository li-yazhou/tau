import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/health": "http://127.0.0.1:3030",
      "/models": "http://127.0.0.1:3030",
      "/backups": "http://127.0.0.1:3030",
      "/attachments": "http://127.0.0.1:3030",
      "/sessions": {
        target: "http://127.0.0.1:3030",
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
