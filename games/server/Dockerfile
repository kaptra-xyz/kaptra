# Build from games/server after `npm run build`. Mount a folder with .env and kaptra-game.json at /data.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY dist ./dist
COPY public ./public
WORKDIR /data
EXPOSE 8787
USER node
CMD ["node", "/app/dist/cli.js", "start"]
