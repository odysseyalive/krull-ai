# Stage 1: Build the app
FROM node:lts-alpine AS build
WORKDIR /app
# node:lts (v26+) no longer bundles yarn or corepack; yarn.lock is classic v1.
RUN npm install -g --no-audit --no-fund yarn@1.22.22
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile
COPY . .
RUN yarn build

# Stage 2: Serve with nginx
FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
