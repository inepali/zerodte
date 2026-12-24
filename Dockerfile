FROM node:22-slim
WORKDIR /app
COPY . .
ENV NODE_ENV=production
VOLUME /app/data
CMD ["node", "src/main.ts"]
