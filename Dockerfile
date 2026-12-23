FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production

# Dependencies first so they are cached between UI-only rebuilds
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js auth.js ./
COPY lib ./lib
COPY public ./public

# Activity history lives here; mount it so it survives updates.
ENV DATA_DIR=/app/data
VOLUME /app/data

EXPOSE 3333
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-3333}/healthz >/dev/null || exit 1

CMD ["node", "server.js"]
