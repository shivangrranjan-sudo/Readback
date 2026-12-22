import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// dev only: proxy API calls to the backend on :3000
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3000",
      "/health": "http://127.0.0.1:3000",
      "/metrics": "http://127.0.0.1:3000",
      "/public": "http://127.0.0.1:3000",
    },
  },
});
