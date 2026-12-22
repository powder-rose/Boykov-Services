import { config } from "./config.js";
import { validHash } from "./auth.js";
import { createApp } from "./app.js";
import { createVision, mailConcurrency } from "./modules/photo-bank/vision.js";
import { modelId, selectPhotos } from "./modules/photo-bank/gateway.js";
import { createIllustrator } from "./modules/photo-bank/illustrator.js";
if (
  process.env.NODE_ENV === "production" &&
  (!validHash(config.passwordHash) ||
    config.workerToken.length < 32 ||
    !config.secureCookies ||
    config.allowedOrigins.some((origin) => !origin.startsWith("https://")))
) {
  throw new Error(
    "Production requires a password hash, internal token, COOKIE_SECURE=true and HTTPS APP_ORIGINS. See README.md.",
  );
}
const key = process.env.PHOTO_GATEWAY_KEY?.trim();
const app = await createApp({
  ...config,
  photoToken: process.env.PHOTO_BANK_TOKEN,
  photoInbox: process.env.PHOTO_INBOX,
  photoAutoScreen: process.env.PHOTO_AUTO_SCREEN === "1",
  photoSuggestion: key
    ? {
        enabled: async () => true,
        describe: createVision({
          key,
          model: modelId,
          timeoutMs: 90000,
          concurrency: mailConcurrency,
        }),
        select: (task) => selectPhotos(key, task),
        generate: createIllustrator(key),
      }
    : null,
});
const listener = app.listen(config.port, config.host, () =>
  console.log(`boykov-services API: http://${config.host}:${config.port}`),
);
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    app.locals.stopPhotoBank?.();
    app.locals.dzen?.stop();
    listener.close(() => {
      app.locals.technical?.stop();
      app.locals.db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 8000).unref();
  });
