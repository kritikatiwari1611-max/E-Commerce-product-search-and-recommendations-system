# ShopSense production image (Node 22 + production dependencies + source).
FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

EXPOSE 3000

# Render (and most hosts) inject PORT; the server reads process.env.PORT.
CMD ["node", "src/server.js"]
