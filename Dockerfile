# VeltriX: one image = API server + website (the Expo web build) + market WebSocket on one port.
# docker build -t veltrix . && docker run -p 8080:8080 -v veltrix-data:/data veltrix
# Secrets (AI key, e-mail key) are passed as environment variables at run time — never baked in.

FROM node:22-bookworm-slim AS web
WORKDIR /src/mobile
COPY mobile/package.json mobile/package-lock.json ./
# Local file: dependencies must be present during the locked install.
COPY mobile/vendor/ ./vendor/
COPY mobile/scripts/patch-expo-cli-tar.cjs ./scripts/
RUN npm ci --no-audit --no-fund
COPY mobile/ ./
# The site talks to its own origin: no API address is compiled in.
RUN npx expo export --platform web --output-dir /site && chmod -R a+rX /site

FROM node:22-bookworm-slim AS server
WORKDIR /src/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY backend/ ./
RUN npm run build

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    WEB_DIST_DIR=/app/site \
    DATABASE_PATH=/data/veltrix.db \
    BACKUP_INTERVAL_HOURS=24 \
    BACKUP_DIR=/data/backups \
    BACKUP_KEEP=14 \
    EMAIL_VERIFICATION=off
# EMAIL_VERIFICATION gates the AI assistant. Without an e-mail service (EMAIL_PROVIDER=resend + key)
# it must be off; once the AI and e-mail are connected, set EMAIL_VERIFICATION=required.
# Behind a hosting platform's proxy (Render, Fly, Railway, nginx…) also set TRUST_PROXY=true,
# otherwise rate limits see the proxy's address. Never set it when the port is exposed directly.
WORKDIR /app/backend
# No runtime dependencies: Node's built-in SQLite, HTTP and WebSocket only.
COPY --from=server /src/backend/package.json ./
COPY --from=server /src/backend/scripts ./scripts
COPY --from=server /src/backend/dist ./dist
COPY --from=web /site /app/site
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
