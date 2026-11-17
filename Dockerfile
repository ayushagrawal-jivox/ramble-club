FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node keycloak/realm.json ./keycloak/realm.json
RUN mkdir /data && chown node:node /data
USER node
ENV PORT=4180 BIND_HOST=0.0.0.0 SQLITE_PATH=/data/store.sqlite
EXPOSE 4180
CMD ["npm","start"]
