FROM node:20-slim

WORKDIR /app

COPY package.json package-lock.json ./
COPY client/package.json client/package-lock.json ./client/
COPY server/package.json server/package-lock.json ./server/

RUN npm install --omit=dev \
  && npm install --prefix client --include=dev \
  && npm install --prefix server --omit=dev

COPY . .

RUN npm run build --prefix client

ENV NODE_ENV=production
ENV PORT=10000
EXPOSE 10000

CMD ["node", "server/index.js"]
