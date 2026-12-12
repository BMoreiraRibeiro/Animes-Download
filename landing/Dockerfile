FROM node:22-alpine
RUN apk add --no-cache openssh-client
WORKDIR /app
COPY server.js ./
COPY public ./public
CMD ["node","server.js"]
