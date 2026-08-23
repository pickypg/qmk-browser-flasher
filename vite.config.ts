import { defineConfig } from "vite";

export default defineConfig({
  // Relative asset paths so the build works when served from a subpath,
  // e.g. GitHub Pages at https://<user>.github.io/qmk-browser-flasher/.
  base: "./",
  server: {
    // WebUSB/WebHID require a secure context; localhost is exempt by
    // browsers, but a fixed host makes device-permission grants stick
    // across restarts during development.
    host: "localhost",
  },
});
