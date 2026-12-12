FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
COPY public ./public
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/package*.json ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY scripts/hosted-user.mjs scripts/restore-pilot.mjs ./scripts/
COPY releases/Stockbridge-Connector.zip ./connector.zip
RUN mkdir /workspace && chown node:node /workspace
USER node
ENV STOCKBRIDGE_DATA_DIR=/workspace
EXPOSE 4310
CMD ["node","dist/src/server/main.js"]
