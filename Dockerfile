FROM node:22-bookworm-slim AS client-build
WORKDIR /app/client
COPY client/package.json ./
RUN npm install
COPY client/ ./
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app

# better-sqlite3 needs build tools to compile its native binding
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ gosu \
  && rm -rf /var/lib/apt/lists/*

COPY server/package.json ./server/
RUN cd server && npm install --omit=dev

COPY server/ ./server/
COPY --from=client-build /app/client/dist ./client/dist

ENV DATA_DIR=/data
ENV PORT=8080
ENV AUTH_USERNAME=aon0829 TRUSTED_PROXIES=
ENV PUID=99 PGID=100
EXPOSE 8080
VOLUME ["/data"]

COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh

# /api/health also makes a new first-login setup code after reset-password (see server/src/cli.js).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

WORKDIR /app/server
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "src/index.js"]
