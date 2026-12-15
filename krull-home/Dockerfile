# Stage 1: build frontend (Vite) and compile server (tsc)
FROM node:lts-alpine AS build
WORKDIR /app
# node:lts (v26+) no longer bundles yarn or corepack; yarn.lock is classic v1.
RUN npm install -g --no-audit --no-fund yarn@1.22.22
COPY package.json ./
RUN yarn install
COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY src ./src
COPY public ./public
COPY server ./server
RUN yarn build && yarn build:server

# Stage 2: minimal runtime — Node + docker CLI for restarting siblings.
# bash, curl and python3 run scripts/install-model.sh and the download-* scripts;
# aria2 fetches big Kiwix ZIMs from several mirrors at once (download-log.sh).
# git commits the Grow page documents in data/grow (server/lib/grow.ts).
FROM node:lts-alpine
WORKDIR /app
RUN npm install -g --no-audit --no-fund yarn@1.22.22
RUN apk add --no-cache docker-cli bash curl aria2 python3 git
COPY package.json ./
RUN yarn install --production
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
EXPOSE 8000
ENV PORT=8000
ENV KRULL_REPO=/workspace
CMD ["node", "dist-server/index.js"]
