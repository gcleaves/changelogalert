# Built on the builder's own processor, whatever the image is for: emulated, npm
# crashes and hangs. The result is JavaScript only, so it runs on any.
FROM --platform=$BUILDPLATFORM node:26-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:26-alpine
ENV NODE_ENV=production PORT=4000 DATABASE_PATH=/app/data/changelog.db
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
RUN mkdir -p /app/data && chown node:node /app/data
USER node
VOLUME ["/app/data"]
EXPOSE 4000
HEALTHCHECK CMD wget -qO- http://127.0.0.1:4000/healthz || exit 1
CMD ["node", "--no-warnings=ExperimentalWarning", "dist/src/server.js"]
