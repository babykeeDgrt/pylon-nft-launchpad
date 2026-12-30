import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig, loadDotEnvIfPresent } from "./config.js";

loadDotEnvIfPresent();
const config = loadConfig();
if (config.mediaConfigError) {
  console.error(
    JSON.stringify({
      event: "media_config_warning",
      error: config.mediaConfigError,
    }),
  );
}

const app = createApp({ config });

serve(
  {
    fetch: app.fetch,
    port: config.port,
  },
  (info) => {
    console.log(
      JSON.stringify({
        event: "server_started",
        port: info.port,
        pylonConfigured: Boolean(config.pylonRpcUrl && config.pylonApiKey),
        mediaConfigured: Boolean(config.mediaUrl && config.mediaOrigin),
        ...(config.mediaOrigin ? { mediaOrigin: config.mediaOrigin } : {}),
      }),
    );
  },
);
