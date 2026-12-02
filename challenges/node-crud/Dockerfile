FROM node:26-slim

WORKDIR /opt/deps

COPY template/package.json template/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

ENV NODE_PATH=/opt/deps/node_modules

USER 65534
