import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiBase = env.VITE_API_URL || process.env.VITE_API_URL || "/api";
  // Dev-only allowed hosts (see apps/admin/vite.config.ts for the rationale).
  const devAllowedHosts = (env.VITE_DEV_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);

  return {
    // The production nginx image serves this application exclusively at
    // /pos/. Keeping one supported base prevents builds whose asset and
    // asset URLs cannot be served by that nginx configuration.
    base: "/pos/",
    server: {
      host: "0.0.0.0",
      port: 5174,
      ...(devAllowedHosts.length > 0 ? { allowedHosts: devAllowedHosts } : {}),
      proxy: {
        "/api": {
          target: "http://localhost:4000",
          changeOrigin: true,
        },
        "/uploads": {
          target: "http://localhost:4000",
          changeOrigin: true,
        },
      },
    },
    plugins: [
      {
        name: "pos-api-base-html",
        transformIndexHtml(html) {
          const withApi = html.replaceAll("__POS_API_BASE__", JSON.stringify(apiBase));
          // Vite strips data-cfasync from the script tag it injects, so add
          // it back here. This prevents Cloudflare Rocket Loader from breaking
          // the module script execution.
          return withApi.replace(
            '<script type="module" crossorigin src=',
            '<script type="module" data-cfasync="false" crossorigin src=',
          );
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
  };
});
