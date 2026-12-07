FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# DATA_DIR: lista, config, estado e filas; DOWNLOAD_FOLDER: vídeos (ambos montados como volumes)
ENV DATA_DIR=/data DOWNLOAD_FOLDER=/downloads PORT=3000 NODE_ENV=production
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/api/config || exit 1
CMD ["node", "server.js"]
