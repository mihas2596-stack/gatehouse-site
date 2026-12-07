import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";

// https://vitejs.dev/config/
export default defineConfig(({ isSsrBuild }) => ({
  define: { "import.meta.env.GATEHOUSE_PREVIEW": JSON.stringify(process.env.VERCEL_ENV === "preview") },
  build: isSsrBuild ? {} : {
    rollupOptions: { input: { public: "index.html", cabinet: "cabinet.html" } },
  },
  server: {
    host: "::",
    port: 8080,
    hmr: {
      overlay: false,
    },
  },
  plugins: [
    react(),
    {
      name: "production-measurement",
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          // Remove the entire block before Vite and the static prerender process it.
          // A runtime guard cannot stop the noscript iframe or DNS hints.
          if (process.env.VERCEL_ENV === "production") return html;
          return html.replace(/<!-- production-measurement:start -->[\s\S]*?<!-- production-measurement:end -->/g, "");
        },
      },
    },
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    dedupe: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime", "@tanstack/react-query", "@tanstack/query-core"],
  },
}));
